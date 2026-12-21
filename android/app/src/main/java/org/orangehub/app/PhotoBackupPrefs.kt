package org.orangehub.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.Locale
import java.util.UUID

data class BackupAuthorizationRecord(
    val generation: Long,
    val binding: String,
    val periodicEnabled: Boolean,
    val grantedAtMs: Long = 0L
)

/**
 * Low-level file & directory durability primitives for FileBackupAuthorizationStore.
 * Injectable so JVM unit tests can deterministically inject unlink, in-place overwrite,
 * floor write, and directory fsync failures on both POSIX and Windows hosts.
 */
interface AuthFileOps {
    fun writeFileAndSync(target: File, content: ByteArray): Boolean
    fun atomicMove(src: File, dst: File): Boolean
    fun deleteFile(target: File): Boolean
    fun overwriteInPlaceAndSync(target: File, content: ByteArray): Boolean
    fun syncDirectory(dir: File): Boolean
}

object DefaultAuthFileOps : AuthFileOps {
    private val isWindowsHost: Boolean =
        (System.getProperty("os.name") ?: "").lowercase(Locale.ROOT).contains("win")

    override fun writeFileAndSync(target: File, content: ByteArray): Boolean {
        return try {
            FileOutputStream(target).use { fos ->
                fos.write(content)
                fos.flush()
                fos.fd.sync()
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    override fun atomicMove(src: File, dst: File): Boolean {
        return try {
            try {
                Files.move(
                    src.toPath(),
                    dst.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Exception) {
                Files.move(
                    src.toPath(),
                    dst.toPath(),
                    StandardCopyOption.REPLACE_EXISTING
                )
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    override fun deleteFile(target: File): Boolean {
        return try {
            Files.deleteIfExists(target.toPath())
            !target.exists()
        } catch (_: Exception) {
            false
        }
    }

    override fun overwriteInPlaceAndSync(target: File, content: ByteArray): Boolean {
        return try {
            FileOutputStream(target, false).use { fos ->
                fos.write(content)
                fos.flush()
                fos.fd.sync()
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    override fun syncDirectory(dir: File): Boolean {
        if (isWindowsHost) {
            // Windows NTFS does not allow opening a directory FileChannel for fsync;
            // POSIX/Android always executes real directory fsync below.
            return dir.isDirectory
        }
        return try {
            FileChannel.open(dir.toPath(), StandardOpenOption.READ).use { ch ->
                ch.force(true)
            }
            true
        } catch (_: Exception) {
            false
        }
    }
}

/**
 * Independent durable authorization switch/record for photo backup, separate from SharedPreferences.
 * Authorized background backup stays valid indefinitely until explicitly revoked or rejected by the
 * Immich server (no local TTL expiry). Revocation durably invalidates the active authorization switch
 * (unlinking + syncing parent directory, with in-place synced overwrite fallback if unlink fails) AND
 * durably persists a monotonic revocation floor (file fsync + directory fsync). Any persistence error
 * is propagated so callers never falsely acknowledge revocation when durable invalidation cannot be
 * guaranteed.
 */
interface BackupAuthorizationStore {
    fun grantAuthorization(generation: Long, binding: String, periodicEnabled: Boolean): Boolean
    fun revokeDurable(minGeneration: Long): Boolean
    fun readAuthorization(): BackupAuthorizationRecord?
    fun readRevocationFloor(): Long
}

class FileBackupAuthorizationStore(
    private val authDir: File,
    private val fileOps: AuthFileOps = DefaultAuthFileOps,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) : BackupAuthorizationStore {

    private val authFile = File(authDir, "backup_auth_switch.json")
    private val legacyLeaseFile = File(authDir, "backup_auth_lease.json")
    private val floorFile = File(authDir, "backup_revocation_floor.txt")

    private fun atomicWriteText(target: File, content: String): Boolean {
        return try {
            if (!authDir.exists() && !authDir.mkdirs()) {
                return false
            }
            val tmp = File(authDir, "${target.name}.${UUID.randomUUID()}.tmp")
            try {
                if (!fileOps.writeFileAndSync(tmp, content.toByteArray(Charsets.UTF_8))) {
                    fileOps.deleteFile(tmp)
                    return false
                }
                if (!fileOps.atomicMove(tmp, target)) {
                    fileOps.deleteFile(tmp)
                    return false
                }
                fileOps.syncDirectory(authDir)
            } catch (_: Exception) {
                try {
                    if (tmp.exists()) fileOps.deleteFile(tmp)
                } catch (_: Exception) {
                }
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    override fun grantAuthorization(generation: Long, binding: String, periodicEnabled: Boolean): Boolean {
        val normBinding = binding.trim().lowercase(Locale.ROOT)
        if (generation <= 0L || normBinding.isBlank()) return false
        val floor = readRevocationFloor()
        if (floor == Long.MAX_VALUE || (floor > 0L && generation < floor)) return false
        if (!authDir.exists() && !authDir.mkdirs()) return false
        // Require verified directory sync support before granting a cross-restart authorization record.
        if (!fileOps.syncDirectory(authDir)) return false

        val now = clockMs()
        val payload = JSONObject().apply {
            put("generation", generation)
            put("binding", normBinding)
            put("periodicEnabled", periodicEnabled)
            put("grantedAtMs", now)
            put("durableSyncVerified", true)
        }.toString()
        val written = atomicWriteText(authFile, payload)
        if (!written) {
            // Best-effort remove any unsynced authorization file so a non-durable grant cannot survive restart.
            fileOps.deleteFile(authFile)
            return false
        }
        // Best-effort clean up any legacy lease file from earlier builds.
        if (legacyLeaseFile.exists()) {
            fileOps.deleteFile(legacyLeaseFile)
        }
        return true
    }

    @Synchronized
    override fun revokeDurable(minGeneration: Long): Boolean {
        // Step 1: Durably invalidate authorization switch file: unlink + sync parent directory.
        // If unlink fails while authFile still exists, fall back to in-place synced overwrite so
        // readAuthorization() fails closed across restart even when directory modification is blocked.
        val authExisted = authFile.exists()
        val authUnlinked = if (authExisted) fileOps.deleteFile(authFile) else true
        if (legacyLeaseFile.exists()) {
            fileOps.deleteFile(legacyLeaseFile)
        }
        val dirSyncedAfterDelete = if (authUnlinked) {
            if (!authDir.exists()) true else fileOps.syncDirectory(authDir)
        } else {
            false
        }
        var recordInvalidatedDurably = authUnlinked && !authFile.exists() && dirSyncedAfterDelete

        if (!recordInvalidatedDurably && authFile.exists()) {
            val revokedMarker = JSONObject().apply {
                put("revoked", true)
                put("minGeneration", maxOf(minGeneration, 1L))
            }.toString()
            if (fileOps.overwriteInPlaceAndSync(authFile, revokedMarker.toByteArray(Charsets.UTF_8))) {
                recordInvalidatedDurably = true
            }
        }

        // Step 2: Durably persist monotonic revocation floor (file fsync + directory fsync).
        val existingFloor = readRevocationFloor().let { if (it == Long.MAX_VALUE) 0L else it }
        val nextFloor = maxOf(existingFloor, minGeneration, 1L)
        val floorPersistedDurably = atomicWriteText(floorFile, nextFloor.toString())

        // Propagate ANY persistence error: revocation is reported durable ONLY when BOTH
        // authorization-switch invalidation AND revocation floor persistence completed durably.
        return recordInvalidatedDurably && floorPersistedDurably
    }

    @Synchronized
    override fun readAuthorization(): BackupAuthorizationRecord? {
        val targetFile = when {
            authFile.exists() -> authFile
            legacyLeaseFile.exists() -> legacyLeaseFile
            else -> return null
        }
        if (!targetFile.isFile) return null
        return try {
            val raw = targetFile.readText(Charsets.UTF_8)
            val obj = JSONObject(raw)
            if (obj.optBoolean("revoked", false)) return null
            if (!obj.optBoolean("durableSyncVerified", true)) return null
            val gen = obj.optLong("generation", 0L)
            val binding = obj.optString("binding", "").trim().lowercase(Locale.ROOT)
            val periodicEnabled = obj.optBoolean("periodicEnabled", false)
            val grantedAtMs = obj.optLong("grantedAtMs", 0L)
            if (gen <= 0L || binding.isBlank()) {
                null
            } else {
                BackupAuthorizationRecord(
                    generation = gen,
                    binding = binding,
                    periodicEnabled = periodicEnabled,
                    grantedAtMs = grantedAtMs
                )
            }
        } catch (_: Exception) {
            null
        }
    }

    @Synchronized
    override fun readRevocationFloor(): Long {
        if (!floorFile.exists()) return 0L
        if (!floorFile.isFile) return Long.MAX_VALUE
        return try {
            val raw = floorFile.readText(Charsets.UTF_8).trim()
            raw.toLongOrNull()?.takeIf { it >= 0L } ?: Long.MAX_VALUE
        } catch (_: Exception) {
            Long.MAX_VALUE
        }
    }
}

internal class InMemoryBackupAuthorizationStore : BackupAuthorizationStore {
    private var record: BackupAuthorizationRecord? = null
    private var floor: Long = 0L

    @Synchronized
    override fun grantAuthorization(generation: Long, binding: String, periodicEnabled: Boolean): Boolean {
        val norm = binding.trim().lowercase(Locale.ROOT)
        if (generation <= 0L || norm.isBlank()) return false
        if (floor > 0L && generation < floor) return false
        record = BackupAuthorizationRecord(generation, norm, periodicEnabled)
        return true
    }

    @Synchronized
    override fun revokeDurable(minGeneration: Long): Boolean {
        record = null
        floor = maxOf(floor, minGeneration, 1L)
        return true
    }

    @Synchronized
    override fun readAuthorization(): BackupAuthorizationRecord? = record

    @Synchronized
    override fun readRevocationFloor(): Long = floor
}

object PhotoBackupPrefs {
    private const val PREFS_NAME = "family_hub_photo_backup"
    private const val HASH_CACHE_PREFS = "family_hub_sha1_cache"

    private const val KEY_SERVER_URL = "server_url"
    private const val KEY_API_KEY = "api_key"
    private const val KEY_IMMICH_EMAIL = "immich_email"
    private const val KEY_ACCOUNT_BINDING = "account_binding"
    private const val KEY_ACCOUNT_GENERATION = "account_generation"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_WIFI_ONLY = "wifi_only"
    private const val KEY_CHARGING_ONLY = "charging_only"
    private const val KEY_BUCKETS = "selected_buckets"

    private const val KEY_IS_RUNNING = "is_running"
    private const val KEY_CURRENT = "current"
    private const val KEY_TOTAL = "total"
    private const val KEY_CURRENT_FILE = "current_file"
    private const val KEY_BACKED_UP_COUNT = "backed_up_count"
    private const val KEY_LAST_SYNC_AT = "last_sync_at"
    private const val KEY_LAST_STATUS = "last_status"
    private const val KEY_LAST_ERROR = "last_error"

    private const val KEY_SCHED_SCHEMA_VER = "sched_periodic_schema_ver"
    private const val KEY_SCHED_GENERATION = "sched_periodic_generation"
    private const val KEY_SCHED_BINDING = "sched_periodic_binding"
    private const val KEY_SCHED_WIFI_ONLY = "sched_periodic_wifi_only"
    private const val KEY_SCHED_CHARGING_ONLY = "sched_periodic_charging_only"
    internal const val CURRENT_PERIODIC_SCHEMA_VER = 2

    const val DEFAULT_PHOTOS_HOST = BuildConfig.PHOTOS_BASE_HOST
    const val DEFAULT_PHOTOS_URL = BuildConfig.PHOTOS_BASE_URL
    const val REVOKED_SENTINEL = "__FAMILY_HUB_UNBOUND_REVOKED__"

    enum class PeriodicSyncAction {
        FAIL_CLOSED_CANCEL,
        CANCEL,
        REPLACE_LEGACY,
        REPLACE_GENERATION,
        UPDATE_CONSTRAINTS,
        KEEP_EXISTING
    }

    data class ScheduledPeriodicState(
        val schemaVersion: Int,
        val generation: Long,
        val binding: String,
        val wifiOnly: Boolean,
        val chargingOnly: Boolean
    )

    data class PeriodicSyncPlan(
        val action: PeriodicSyncAction,
        val snapshot: AccountSnapshot,
        val wifiOnly: Boolean,
        val chargingOnly: Boolean
    )

    data class AccountSnapshot(
        val binding: String,
        val immichEmail: String,
        val apiKey: String,
        val generation: Long,
        val enabled: Boolean
    ) {
        val isComplete: Boolean
            get() = binding.isNotBlank() &&
                immichEmail.isNotBlank() &&
                apiKey.isNotBlank() &&
                apiKey != REVOKED_SENTINEL &&
                immichEmail != REVOKED_SENTINEL &&
                generation > 0L
    }

    enum class RevocationRetryOutcome {
        REVOKED_PERSISTED,
        ALREADY_REVOKED,
        SUPERSEDED_NO_OP,
        RETRY_NEEDED
    }

    data class RevocationResult(
        val generation: Long,
        val persisted: Boolean
    )

    data class SaveConfigResult(
        val generation: Long,
        val shouldCancelRunningWork: Boolean,
        val accepted: Boolean = true,
        val persisted: Boolean = true
    )

    private val failClosedGenerationFloor = java.util.WeakHashMap<SharedPreferences, Long>()
    private val failClosedStatusOverride = java.util.WeakHashMap<SharedPreferences, String>()
    private val failClosedErrorOverride = java.util.WeakHashMap<SharedPreferences, String>()
    private val defaultAuthStores = java.util.WeakHashMap<SharedPreferences, BackupAuthorizationStore>()

    @Synchronized
    internal fun defaultAuthStoreFor(p: SharedPreferences): BackupAuthorizationStore {
        return defaultAuthStores.getOrPut(p) { InMemoryBackupAuthorizationStore() }
    }

    internal fun authStore(ctx: Context): BackupAuthorizationStore {
        val baseDir = try {
            ctx.noBackupFilesDir
        } catch (_: Throwable) {
            ctx.filesDir
        }
        return FileBackupAuthorizationStore(File(baseDir, "photo_backup_auth"))
    }

    private fun isRecordValid(
        floor: Long,
        record: BackupAuthorizationRecord?,
        generation: Long,
        binding: String,
        requireEnabled: Boolean
    ): Boolean {
        val normBinding = binding.trim().lowercase(Locale.ROOT)
        if (generation <= 0L || normBinding.isBlank()) return false
        if (floor == Long.MAX_VALUE || (floor > 0L && generation < floor)) return false
        if (record == null) return false
        if (record.generation != generation) return false
        if (!record.binding.equals(normBinding, ignoreCase = true)) return false
        if (requireEnabled && !record.periodicEnabled) return false
        return true
    }

    private fun isAuthorizationValid(
        authStore: BackupAuthorizationStore,
        generation: Long,
        binding: String,
        requireEnabled: Boolean
    ): Boolean {
        val floor = authStore.readRevocationFloor()
        val record = authStore.readAuthorization()
        return isRecordValid(floor, record, generation, binding, requireEnabled)
    }

    private fun readRawDiskFields(p: SharedPreferences): RawDiskFields {
        val rawKey = (p.getString(KEY_API_KEY, "") ?: "").trim()
        val rawEmail = (p.getString(KEY_IMMICH_EMAIL, "") ?: "").trim()
        val rawBinding = (p.getString(KEY_ACCOUNT_BINDING, "") ?: "").trim().lowercase(Locale.ROOT)
        val apiKey = if (rawKey == REVOKED_SENTINEL) "" else rawKey
        val email = if (rawEmail == REVOKED_SENTINEL) "" else rawEmail
        val binding = when {
            rawBinding == REVOKED_SENTINEL.lowercase(Locale.ROOT) -> ""
            rawBinding.isNotBlank() -> rawBinding
            email.isNotBlank() -> email.lowercase(Locale.ROOT)
            else -> ""
        }
        val gen = p.getLong(KEY_ACCOUNT_GENERATION, 0L)
        val rawEnabled = p.getBoolean(KEY_ENABLED, false)
        return RawDiskFields(binding, email, apiKey, gen, rawEnabled)
    }

    private data class RawDiskFields(
        val binding: String,
        val email: String,
        val apiKey: String,
        val generation: Long,
        val rawEnabled: Boolean
    ) {
        val hasAnyActiveDiskState: Boolean
            get() = binding.isNotBlank() || email.isNotBlank() || apiKey.isNotBlank() || rawEnabled
    }

    @Synchronized
    internal fun isFailClosedBlocked(
        p: SharedPreferences,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): Boolean {
        if ((failClosedGenerationFloor[p] ?: 0L) > 0L) return true
        val floor = authStore.readRevocationFloor()
        if (floor == Long.MAX_VALUE) return true
        val disk = readRawDiskFields(p)
        if (disk.hasAnyActiveDiskState) {
            if (floor > 0L && disk.generation < floor) return true
            if (!isAuthorizationValid(authStore, disk.generation, disk.binding, requireEnabled = false)) return true
            if (disk.rawEnabled && !isAuthorizationValid(authStore, disk.generation, disk.binding, requireEnabled = true)) return true
        }
        return false
    }

    @Synchronized
    fun isFailClosedBlocked(ctx: Context): Boolean = isFailClosedBlocked(prefs(ctx), authStore(ctx))

    @Synchronized
    private fun markFailClosedBlocked(
        p: SharedPreferences,
        minGeneration: Long,
        statusOverride: String? = null,
        errorOverride: String? = null
    ) {
        val existing = failClosedGenerationFloor[p] ?: 0L
        failClosedGenerationFloor[p] = maxOf(existing, minGeneration, 1L)
        if (!statusOverride.isNullOrBlank()) {
            failClosedStatusOverride[p] = statusOverride
        }
        if (!errorOverride.isNullOrBlank()) {
            failClosedErrorOverride[p] = errorOverride
        }
    }

    @Synchronized
    private fun clearFailClosedBlocked(p: SharedPreferences) {
        failClosedGenerationFloor.remove(p)
        failClosedStatusOverride.remove(p)
        failClosedErrorOverride.remove(p)
    }

    @Synchronized
    internal fun isRevocationPersistenceFailed(p: SharedPreferences): Boolean =
        (failClosedGenerationFloor[p] ?: 0L) > 0L

    @Synchronized
    internal fun getEffectiveLastStatus(p: SharedPreferences): String =
        failClosedStatusOverride[p] ?: (p.getString(KEY_LAST_STATUS, "") ?: "")

    @Synchronized
    internal fun getEffectiveLastError(p: SharedPreferences): String =
        failClosedErrorOverride[p] ?: (p.getString(KEY_LAST_ERROR, "") ?: "")

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun hashPrefs(ctx: Context): SharedPreferences =
        ctx.getSharedPreferences(HASH_CACHE_PREFS, Context.MODE_PRIVATE)

    fun getServerUrl(@Suppress("UNUSED_PARAMETER") ctx: Context): String = DEFAULT_PHOTOS_URL

    @Synchronized
    internal fun getAccountSnapshot(
        p: SharedPreferences,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): AccountSnapshot {
        val memFloor = failClosedGenerationFloor[p] ?: 0L
        val durableFloor = authStore.readRevocationFloor()
        val safeDurableFloor = if (durableFloor == Long.MAX_VALUE) 0L else durableFloor
        val disk = readRawDiskFields(p)

        if (memFloor > 0L || durableFloor == Long.MAX_VALUE) {
            return AccountSnapshot(
                binding = "",
                immichEmail = "",
                apiKey = "",
                generation = maxOf(disk.generation, memFloor, safeDurableFloor),
                enabled = false
            )
        }

        val record = authStore.readAuthorization()
        val validAny = isRecordValid(durableFloor, record, disk.generation, disk.binding, requireEnabled = false)
        val validEnabled = isRecordValid(durableFloor, record, disk.generation, disk.binding, requireEnabled = true)

        if (disk.hasAnyActiveDiskState) {
            if ((durableFloor > 0L && disk.generation < durableFloor) || !validAny || (disk.rawEnabled && !validEnabled)) {
                return AccountSnapshot(
                    binding = "",
                    immichEmail = "",
                    apiKey = "",
                    generation = maxOf(disk.generation, memFloor, safeDurableFloor),
                    enabled = false
                )
            }
        }

        if (disk.binding.isBlank() || disk.email.isBlank() || disk.apiKey.isBlank() || disk.generation <= 0L || !validAny) {
            return AccountSnapshot(
                binding = "",
                immichEmail = "",
                apiKey = "",
                generation = maxOf(disk.generation, safeDurableFloor),
                enabled = false
            )
        }

        val enabled = disk.rawEnabled && validEnabled
        return AccountSnapshot(
            binding = disk.binding,
            immichEmail = disk.email,
            apiKey = disk.apiKey,
            generation = disk.generation,
            enabled = enabled
        )
    }

    data class PendingRevocationDescriptor(
        val generation: Long,
        val binding: String,
        val lastStatus: String,
        val lastError: String
    )

    @Synchronized
    internal fun getPendingRevocationRetryDescriptor(
        p: SharedPreferences,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): PendingRevocationDescriptor? {
        val disk = readRawDiskFields(p)
        if (!disk.hasAnyActiveDiskState) return null
        if (!isFailClosedBlocked(p, authStore)) return null
        if (disk.generation <= 0L || disk.binding.isBlank()) return null
        return PendingRevocationDescriptor(
            generation = disk.generation,
            binding = disk.binding,
            lastStatus = getEffectiveLastStatus(p),
            lastError = getEffectiveLastError(p)
        )
    }

    @Synchronized
    fun getPendingRevocationRetryDescriptor(ctx: Context): PendingRevocationDescriptor? =
        getPendingRevocationRetryDescriptor(prefs(ctx), authStore(ctx))

    @Synchronized
    fun getAccountSnapshot(ctx: Context): AccountSnapshot = getAccountSnapshot(prefs(ctx), authStore(ctx))

    @Synchronized
    fun getApiKey(ctx: Context): String = getAccountSnapshot(ctx).apiKey

    @Synchronized
    fun getImmichEmail(ctx: Context): String = getAccountSnapshot(ctx).immichEmail

    @Synchronized
    fun getAccountBinding(ctx: Context): String = getAccountSnapshot(ctx).binding

    @Synchronized
    fun getGeneration(ctx: Context): Long = getAccountSnapshot(ctx).generation

    @Synchronized
    fun isEnabled(ctx: Context): Boolean = getAccountSnapshot(ctx).enabled

    @Synchronized
    fun isWifiOnly(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_WIFI_ONLY, true)

    @Synchronized
    fun isChargingOnly(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_CHARGING_ONLY, false)

    @Synchronized
    fun getSelectedBuckets(ctx: Context): Set<String> {
        val raw = prefs(ctx).getString(KEY_BUCKETS, null)
        if (raw.isNullOrBlank()) return setOf("Camera")
        return try {
            val arr = JSONArray(raw)
            val set = LinkedHashSet<String>()
            for (i in 0 until arr.length()) {
                val s = arr.optString(i)
                if (s.isNotBlank()) set.add(s)
            }
            if (set.isEmpty()) setOf("Camera") else set
        } catch (_: Exception) {
            setOf("Camera")
        }
    }

    @Synchronized
    internal fun getScheduledPeriodicState(p: SharedPreferences): ScheduledPeriodicState {
        return ScheduledPeriodicState(
            schemaVersion = p.getInt(KEY_SCHED_SCHEMA_VER, 0),
            generation = p.getLong(KEY_SCHED_GENERATION, 0L),
            binding = (p.getString(KEY_SCHED_BINDING, "") ?: "").trim().lowercase(Locale.ROOT),
            wifiOnly = p.getBoolean(KEY_SCHED_WIFI_ONLY, true),
            chargingOnly = p.getBoolean(KEY_SCHED_CHARGING_ONLY, false)
        )
    }

    @Synchronized
    internal fun recordScheduledPeriodicState(
        p: SharedPreferences,
        generation: Long,
        binding: String,
        wifiOnly: Boolean,
        chargingOnly: Boolean
    ): Boolean {
        return p.edit()
            .putInt(KEY_SCHED_SCHEMA_VER, CURRENT_PERIODIC_SCHEMA_VER)
            .putLong(KEY_SCHED_GENERATION, generation)
            .putString(KEY_SCHED_BINDING, binding.trim().lowercase(Locale.ROOT))
            .putBoolean(KEY_SCHED_WIFI_ONLY, wifiOnly)
            .putBoolean(KEY_SCHED_CHARGING_ONLY, chargingOnly)
            .commit()
    }

    @Synchronized
    fun recordScheduledPeriodicState(
        ctx: Context,
        generation: Long,
        binding: String,
        wifiOnly: Boolean,
        chargingOnly: Boolean
    ): Boolean = recordScheduledPeriodicState(prefs(ctx), generation, binding, wifiOnly, chargingOnly)

    @Synchronized
    internal fun clearScheduledPeriodicState(p: SharedPreferences): Boolean {
        return p.edit()
            .putLong(KEY_SCHED_GENERATION, 0L)
            .putString(KEY_SCHED_BINDING, "")
            .commit()
    }

    @Synchronized
    fun clearScheduledPeriodicState(ctx: Context): Boolean = clearScheduledPeriodicState(prefs(ctx))

    @Synchronized
    internal fun decidePeriodicSync(
        p: SharedPreferences,
        secureChannelSupported: Boolean,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): PeriodicSyncPlan {
        val snap = getAccountSnapshot(p, authStore)
        val wifiOnly = p.getBoolean(KEY_WIFI_ONLY, true)
        val chargingOnly = p.getBoolean(KEY_CHARGING_ONLY, false)
        if (!secureChannelSupported || isFailClosedBlocked(p, authStore)) {
            return PeriodicSyncPlan(PeriodicSyncAction.FAIL_CLOSED_CANCEL, snap, wifiOnly, chargingOnly)
        }
        if (!snap.enabled || !snap.isComplete) {
            return PeriodicSyncPlan(PeriodicSyncAction.CANCEL, snap, wifiOnly, chargingOnly)
        }
        val sched = getScheduledPeriodicState(p)
        if (sched.schemaVersion < CURRENT_PERIODIC_SCHEMA_VER || sched.generation <= 0L || sched.binding.isBlank()) {
            return PeriodicSyncPlan(PeriodicSyncAction.REPLACE_LEGACY, snap, wifiOnly, chargingOnly)
        }
        if (sched.generation != snap.generation || !sched.binding.equals(snap.binding, ignoreCase = true)) {
            return PeriodicSyncPlan(PeriodicSyncAction.REPLACE_GENERATION, snap, wifiOnly, chargingOnly)
        }
        if (sched.wifiOnly != wifiOnly || sched.chargingOnly != chargingOnly) {
            return PeriodicSyncPlan(PeriodicSyncAction.UPDATE_CONSTRAINTS, snap, wifiOnly, chargingOnly)
        }
        return PeriodicSyncPlan(PeriodicSyncAction.KEEP_EXISTING, snap, wifiOnly, chargingOnly)
    }

    @Synchronized
    fun decidePeriodicSync(ctx: Context, secureChannelSupported: Boolean): PeriodicSyncPlan =
        decidePeriodicSync(prefs(ctx), secureChannelSupported, authStore(ctx))

    @Synchronized
    internal fun clearCredentialsAndDisable(
        p: SharedPreferences,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p),
        lastStatus: String = "",
        lastError: String = ""
    ): RevocationResult {
        val blockedFloor = failClosedGenerationFloor[p] ?: 0L
        val durableFloor = authStore.readRevocationFloor().let { if (it == Long.MAX_VALUE) 0L else it }
        val nextGen = maxOf(p.getLong(KEY_ACCOUNT_GENERATION, 0L), blockedFloor, durableFloor, 0L) + 1L
        ActiveBackupRegistry.cancelAll()
        // Step 1 (ALWAYS FIRST): durably revoke independent authorization switch (unlink frees space even on ENOSPC)
        val authRevoked = authStore.revokeDurable(nextGen)
        // Step 2: durably clear SharedPreferences credentials & schedule state
        val prefsCommitted = p.edit()
            .putLong(KEY_ACCOUNT_GENERATION, nextGen)
            .putString(KEY_SERVER_URL, DEFAULT_PHOTOS_URL)
            .putString(KEY_API_KEY, "")
            .putString(KEY_IMMICH_EMAIL, "")
            .putString(KEY_ACCOUNT_BINDING, "")
            .putBoolean(KEY_ENABLED, false)
            .putBoolean(KEY_IS_RUNNING, false)
            .putInt(KEY_CURRENT, 0)
            .putInt(KEY_TOTAL, 0)
            .putString(KEY_CURRENT_FILE, "")
            .putString(KEY_LAST_STATUS, lastStatus)
            .putString(KEY_LAST_ERROR, lastError)
            .putLong(KEY_SCHED_GENERATION, 0L)
            .putString(KEY_SCHED_BINDING, "")
            .commit()
        val persisted = authRevoked && prefsCommitted
        if (persisted) {
            clearFailClosedBlocked(p)
        } else {
            // Keep backup blocked fail-closed in-memory (and via unlinked switch on disk) until durable invalidation succeeds.
            val failStatus = if (lastStatus.isNotBlank()) "$lastStatus（本地撤销持久化失败，将自动重试）" else "本地授权撤销持久化失败，备份已阻断并等待重试"
            val failError = buildString {
                if (lastError.isNotBlank()) {
                    append(lastError)
                    append("；")
                }
                append("本地凭证持久化清除失败（authStore=")
                append(if (authRevoked) "ok" else "failed")
                append(", prefs=")
                append(if (prefsCommitted) "ok" else "failed")
                append("），已停止传输并将自动重试撤销")
            }
            markFailClosedBlocked(p, nextGen, statusOverride = failStatus, errorOverride = failError)
        }
        return RevocationResult(generation = nextGen, persisted = persisted)
    }

    @Synchronized
    fun clearCredentialsAndDisable(
        ctx: Context,
        lastStatus: String = "",
        lastError: String = ""
    ): RevocationResult =
        clearCredentialsAndDisable(prefs(ctx), authStore(ctx), lastStatus, lastError)

    /**
     * Generation-scoped durable revocation retry (R1-M2).
     * Retries durable clearing of authorization store + SharedPreferences ONLY while the target
     * (expectedGeneration, expectedBinding) has not been superseded by a newer account/generation.
     * NEVER uploads and NEVER clears or revokes a newer account's credentials.
     */
    @Synchronized
    internal fun retryDurableRevocationForGeneration(
        p: SharedPreferences,
        expectedGeneration: Long,
        expectedBinding: String,
        lastStatus: String,
        lastError: String,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): RevocationRetryOutcome {
        val normBinding = expectedBinding.trim().lowercase(Locale.ROOT)
        if (expectedGeneration <= 0L || normBinding.isBlank()) {
            return RevocationRetryOutcome.SUPERSEDED_NO_OP
        }
        val disk = readRawDiskFields(p)
        val authRec = authStore.readAuthorization()
        val durableFloor = authStore.readRevocationFloor()

        val diskHasNewerAccount = disk.hasAnyActiveDiskState && (
            disk.generation > expectedGeneration ||
                (disk.binding.isNotBlank() && !disk.binding.equals(normBinding, ignoreCase = true))
            )
        val authHasNewerAccount = authRec != null && (
            authRec.generation > expectedGeneration ||
                !authRec.binding.equals(normBinding, ignoreCase = true)
            )
        if (diskHasNewerAccount || authHasNewerAccount) {
            return RevocationRetryOutcome.SUPERSEDED_NO_OP
        }

        val diskHasTarget = disk.hasAnyActiveDiskState &&
            disk.generation == expectedGeneration &&
            disk.binding.equals(normBinding, ignoreCase = true)
        val authHasTarget = authRec != null &&
            authRec.generation == expectedGeneration &&
            authRec.binding.equals(normBinding, ignoreCase = true)
        val floorBehind = durableFloor != Long.MAX_VALUE && durableFloor <= expectedGeneration
        val hasInMemoryBlock = (failClosedGenerationFloor[p] ?: 0L) > 0L

        if (!diskHasTarget && !authHasTarget) {
            if (!floorBehind) {
                if (hasInMemoryBlock && !disk.hasAnyActiveDiskState && authRec == null) {
                    clearFailClosedBlocked(p)
                }
                return RevocationRetryOutcome.ALREADY_REVOKED
            }
            if (!hasInMemoryBlock && disk.generation != expectedGeneration + 1L) {
                return RevocationRetryOutcome.ALREADY_REVOKED
            }
        }

        val rev = clearCredentialsAndDisable(p, authStore, lastStatus, lastError)
        return if (rev.persisted) {
            RevocationRetryOutcome.REVOKED_PERSISTED
        } else {
            RevocationRetryOutcome.RETRY_NEEDED
        }
    }

    @Synchronized
    fun retryDurableRevocationForGeneration(
        ctx: Context,
        expectedGeneration: Long,
        expectedBinding: String,
        lastStatus: String,
        lastError: String
    ): RevocationRetryOutcome = retryDurableRevocationForGeneration(
        p = prefs(ctx),
        expectedGeneration = expectedGeneration,
        expectedBinding = expectedBinding,
        lastStatus = lastStatus,
        lastError = lastError,
        authStore = authStore(ctx)
    )

    @Synchronized
    internal fun clearCredentialsAndDisableIfGenerationMatches(
        p: SharedPreferences,
        expectedGeneration: Long,
        expectedBinding: String,
        lastStatus: String,
        lastError: String,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): RevocationResult? {
        if (expectedGeneration <= 0L || expectedBinding.isBlank()) return null
        val snap = getAccountSnapshot(p, authStore)
        if (!snap.isComplete ||
            snap.generation != expectedGeneration ||
            !snap.binding.equals(expectedBinding.trim(), ignoreCase = true)
        ) {
            return null
        }
        return clearCredentialsAndDisable(p, authStore, lastStatus, lastError)
    }

    @Synchronized
    fun clearCredentialsAndDisableIfGenerationMatches(
        ctx: Context,
        expectedGeneration: Long,
        expectedBinding: String,
        lastStatus: String,
        lastError: String
    ): RevocationResult? = clearCredentialsAndDisableIfGenerationMatches(
        p = prefs(ctx),
        expectedGeneration = expectedGeneration,
        expectedBinding = expectedBinding,
        lastStatus = lastStatus,
        lastError = lastError,
        authStore = authStore(ctx)
    )

    @Synchronized
    internal fun saveConfig(
        p: SharedPreferences,
        apiKey: String?,
        immichEmail: String?,
        enabled: Boolean?,
        wifiOnly: Boolean?,
        chargingOnly: Boolean?,
        selectedBuckets: List<String>?,
        clearCredentials: Boolean = false,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): SaveConfigResult {
        val cleanKey = apiKey?.trim()
        val cleanEmail = immichEmail?.trim()
        if (clearCredentials || cleanKey == REVOKED_SENTINEL || cleanEmail == REVOKED_SENTINEL) {
            val rev = clearCredentialsAndDisable(p, authStore)
            return SaveConfigResult(
                generation = rev.generation,
                shouldCancelRunningWork = true,
                accepted = rev.persisted,
                persisted = rev.persisted
            )
        }

        val wasBlocked = isFailClosedBlocked(p, authStore)
        val blockedFloor = failClosedGenerationFloor[p] ?: 0L
        val durableFloor = authStore.readRevocationFloor().let { if (it == Long.MAX_VALUE) 0L else it }
        val diskGen = p.getLong(KEY_ACCOUNT_GENERATION, 0L)
        val prevSnap = getAccountSnapshot(p, authStore)
        val hasAccountField = (apiKey != null) || (immichEmail != null)

        if (hasAccountField) {
            // Atomic account identity + credential requirement: NEVER pair a new binding with an old key
            // or a new key with a previous/blank binding. Reject incomplete account changes cleanly.
            if (cleanKey.isNullOrBlank() || cleanEmail.isNullOrBlank()) {
                if (enabled == false) {
                    val nextGen = maxOf(prevSnap.generation, diskGen, blockedFloor, durableFloor, 0L) + 1L
                    ActiveBackupRegistry.cancelAllExcept(nextGen)
                    val authRevoked = authStore.revokeDurable(nextGen)
                    val committed = p.edit()
                        .putLong(KEY_ACCOUNT_GENERATION, nextGen)
                        .putBoolean(KEY_ENABLED, false)
                        .putBoolean(KEY_IS_RUNNING, false)
                        .commit()
                    val persisted = if (committed && authRevoked) {
                        if (prevSnap.isComplete) {
                            authStore.grantAuthorization(nextGen, prevSnap.binding, periodicEnabled = false)
                        } else {
                            true
                        }
                    } else {
                        false
                    }
                    if (!persisted) {
                        markFailClosedBlocked(p, nextGen)
                        ActiveBackupRegistry.cancelAll()
                    }
                    return SaveConfigResult(
                        generation = nextGen,
                        shouldCancelRunningWork = true,
                        accepted = false,
                        persisted = persisted
                    )
                }
                return SaveConfigResult(
                    generation = prevSnap.generation,
                    shouldCancelRunningWork = false,
                    accepted = false,
                    persisted = !wasBlocked
                )
            }

            val nextBinding = cleanEmail.lowercase(Locale.ROOT)
            val accountChanged = wasBlocked ||
                (prevSnap.binding.isNotBlank() && !prevSnap.binding.equals(nextBinding, ignoreCase = true)) ||
                (prevSnap.apiKey.isNotBlank() && prevSnap.apiKey != cleanKey)
            val turnedOff = (enabled == false)
            val shouldCancel = accountChanged || turnedOff
            val baseGen = maxOf(prevSnap.generation, diskGen, blockedFloor, durableFloor, 0L)
            val nextGen = when {
                shouldCancel -> baseGen + 1L
                baseGen <= 0L -> 1L
                else -> baseGen
            }
            val effectiveEnabled = when {
                accountChanged -> false
                enabled != null -> enabled
                else -> prevSnap.enabled
            }

            // Revoke previous lease BEFORE mutating SharedPreferences when cancelling/switching accounts
            // so a mid-write commit failure cannot leave the old lease active across process restart.
            // Check and propagate any authorization-store persistence failure immediately (R3-B3).
            if (shouldCancel || wasBlocked) {
                val revokedPrev = authStore.revokeDurable(nextGen)
                if (!revokedPrev) {
                    markFailClosedBlocked(p, nextGen)
                    ActiveBackupRegistry.cancelAll()
                    return SaveConfigResult(
                        generation = nextGen,
                        shouldCancelRunningWork = true,
                        accepted = false,
                        persisted = false
                    )
                }
            }

            val ed = p.edit()
            ed.putString(KEY_SERVER_URL, DEFAULT_PHOTOS_URL)
            ed.putLong(KEY_ACCOUNT_GENERATION, nextGen)
            ed.putString(KEY_API_KEY, cleanKey)
            ed.putString(KEY_IMMICH_EMAIL, cleanEmail)
            ed.putString(KEY_ACCOUNT_BINDING, nextBinding)

            if (accountChanged) {
                ed.putBoolean(KEY_ENABLED, false)
                ed.putBoolean(KEY_IS_RUNNING, false)
                ed.putInt(KEY_CURRENT, 0)
                ed.putInt(KEY_TOTAL, 0)
                ed.putString(KEY_CURRENT_FILE, "")
                ed.putInt(KEY_BACKED_UP_COUNT, 0)
                ed.putLong(KEY_LAST_SYNC_AT, 0L)
                ed.putString(KEY_LAST_STATUS, "")
                ed.putString(KEY_LAST_ERROR, "")
            } else if (enabled != null) {
                ed.putBoolean(KEY_ENABLED, enabled)
                if (!enabled) {
                    ed.putBoolean(KEY_IS_RUNNING, false)
                }
            }

            if (wifiOnly != null) ed.putBoolean(KEY_WIFI_ONLY, wifiOnly)
            if (chargingOnly != null) ed.putBoolean(KEY_CHARGING_ONLY, chargingOnly)
            if (selectedBuckets != null) {
                val arr = JSONArray()
                selectedBuckets.distinct().filter { it.isNotBlank() }.forEach { arr.put(it) }
                ed.putString(KEY_BUCKETS, arr.toString())
            }
            val committed = ed.commit()
            if (!committed) {
                if (shouldCancel || wasBlocked) {
                    markFailClosedBlocked(p, nextGen)
                    ActiveBackupRegistry.cancelAll()
                }
                return SaveConfigResult(
                    generation = nextGen,
                    shouldCancelRunningWork = shouldCancel || wasBlocked,
                    accepted = false,
                    persisted = false
                )
            }
            val granted = authStore.grantAuthorization(
                generation = nextGen,
                binding = nextBinding,
                periodicEnabled = effectiveEnabled
            )
            if (!granted) {
                markFailClosedBlocked(p, nextGen)
                ActiveBackupRegistry.cancelAll()
                return SaveConfigResult(
                    generation = nextGen,
                    shouldCancelRunningWork = true,
                    accepted = false,
                    persisted = false
                )
            }
            clearFailClosedBlocked(p)
            if (shouldCancel) {
                ActiveBackupRegistry.cancelAllExcept(nextGen)
            }
            return SaveConfigResult(
                generation = nextGen,
                shouldCancelRunningWork = shouldCancel,
                accepted = true,
                persisted = true
            )
        }

        // Settings-only update (neither apiKey nor immichEmail supplied)
        if (wasBlocked) {
            if (enabled == false) {
                val nextGen = maxOf(prevSnap.generation, diskGen, blockedFloor, durableFloor, 0L) + 1L
                ActiveBackupRegistry.cancelAll()
                val revoked = authStore.revokeDurable(nextGen)
                val committed = p.edit()
                    .putLong(KEY_ACCOUNT_GENERATION, nextGen)
                    .putBoolean(KEY_ENABLED, false)
                    .putBoolean(KEY_IS_RUNNING, false)
                    .commit()
                markFailClosedBlocked(p, nextGen)
                return SaveConfigResult(
                    generation = nextGen,
                    shouldCancelRunningWork = true,
                    accepted = false,
                    persisted = revoked && committed
                )
            }
            return SaveConfigResult(
                generation = prevSnap.generation,
                shouldCancelRunningWork = false,
                accepted = false,
                persisted = false
            )
        }

        if (enabled == true && !prevSnap.isComplete) {
            return SaveConfigResult(
                generation = prevSnap.generation,
                shouldCancelRunningWork = false,
                accepted = false,
                persisted = true
            )
        }

        val turnedOff = (enabled == false)
        val nextGen = if (turnedOff) maxOf(prevSnap.generation, diskGen, durableFloor, 0L) + 1L else prevSnap.generation
        if (turnedOff) {
            // Revoke active lease FIRST and check durability so backup never falsely acknowledges disable
            val revoked = authStore.revokeDurable(nextGen)
            if (!revoked) {
                markFailClosedBlocked(p, nextGen)
                ActiveBackupRegistry.cancelAll()
                return SaveConfigResult(
                    generation = nextGen,
                    shouldCancelRunningWork = true,
                    accepted = false,
                    persisted = false
                )
            }
        }

        val ed = p.edit()
        ed.putString(KEY_SERVER_URL, DEFAULT_PHOTOS_URL)
        if (turnedOff) {
            ed.putLong(KEY_ACCOUNT_GENERATION, nextGen)
            ed.putBoolean(KEY_ENABLED, false)
            ed.putBoolean(KEY_IS_RUNNING, false)
        } else if (enabled != null) {
            ed.putBoolean(KEY_ENABLED, enabled)
        }
        if (wifiOnly != null) ed.putBoolean(KEY_WIFI_ONLY, wifiOnly)
        if (chargingOnly != null) ed.putBoolean(KEY_CHARGING_ONLY, chargingOnly)
        if (selectedBuckets != null) {
            val arr = JSONArray()
            selectedBuckets.distinct().filter { it.isNotBlank() }.forEach { arr.put(it) }
            ed.putString(KEY_BUCKETS, arr.toString())
        }
        val committed = ed.commit()
        if (!committed) {
            if (turnedOff) {
                markFailClosedBlocked(p, nextGen)
                ActiveBackupRegistry.cancelAll()
            }
            return SaveConfigResult(
                generation = nextGen,
                shouldCancelRunningWork = turnedOff,
                accepted = false,
                persisted = false
            )
        }

        if (prevSnap.isComplete) {
            val effectiveEnabled = enabled ?: prevSnap.enabled
            val granted = authStore.grantAuthorization(
                generation = nextGen,
                binding = prevSnap.binding,
                periodicEnabled = effectiveEnabled
            )
            if (!granted) {
                markFailClosedBlocked(p, nextGen)
                ActiveBackupRegistry.cancelAll()
                return SaveConfigResult(
                    generation = nextGen,
                    shouldCancelRunningWork = true,
                    accepted = false,
                    persisted = false
                )
            }
        }

        if (turnedOff) {
            ActiveBackupRegistry.cancelAllExcept(nextGen)
        }
        return SaveConfigResult(
            generation = nextGen,
            shouldCancelRunningWork = turnedOff,
            accepted = true,
            persisted = true
        )
    }

    @Synchronized
    fun saveConfig(
        ctx: Context,
        apiKey: String?,
        immichEmail: String?,
        enabled: Boolean?,
        wifiOnly: Boolean?,
        chargingOnly: Boolean?,
        selectedBuckets: List<String>?,
        clearCredentials: Boolean = false
    ): SaveConfigResult = saveConfig(
        p = prefs(ctx),
        apiKey = apiKey,
        immichEmail = immichEmail,
        enabled = enabled,
        wifiOnly = wifiOnly,
        chargingOnly = chargingOnly,
        selectedBuckets = selectedBuckets,
        clearCredentials = clearCredentials,
        authStore = authStore(ctx)
    )

    @Synchronized
    internal fun isGenerationActive(
        p: SharedPreferences,
        expectedGeneration: Long,
        expectedBinding: String,
        requireEnabled: Boolean,
        expectedApiKey: String? = null,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): Boolean {
        if (expectedGeneration <= 0L || expectedBinding.isBlank()) return false
        val snap = getAccountSnapshot(p, authStore)
        if (!snap.isComplete) return false
        if (snap.generation != expectedGeneration) return false
        if (!snap.binding.equals(expectedBinding.trim(), ignoreCase = true)) return false
        if (expectedApiKey != null && snap.apiKey != expectedApiKey) return false
        if (requireEnabled && !snap.enabled) return false
        return true
    }

    @Synchronized
    fun isGenerationActive(
        ctx: Context,
        expectedGeneration: Long,
        expectedBinding: String,
        requireEnabled: Boolean,
        expectedApiKey: String? = null
    ): Boolean = isGenerationActive(
        p = prefs(ctx),
        expectedGeneration = expectedGeneration,
        expectedBinding = expectedBinding,
        requireEnabled = requireEnabled,
        expectedApiKey = expectedApiKey,
        authStore = authStore(ctx)
    )

    @Synchronized
    internal fun updateProgress(
        p: SharedPreferences,
        isRunning: Boolean,
        current: Int = 0,
        total: Int = 0,
        currentFile: String = "",
        lastStatus: String = "",
        lastError: String = "",
        backedUpDelta: Int = 0,
        markSyncCompleted: Boolean = false,
        expectedGeneration: Long? = null,
        expectedBinding: String? = null,
        authStore: BackupAuthorizationStore = defaultAuthStoreFor(p)
    ): Boolean {
        if (expectedGeneration != null || expectedBinding != null) {
            val expGen = expectedGeneration ?: return false
            val expBind = expectedBinding?.trim() ?: ""
            if (expGen <= 0L || expBind.isBlank()) return false
            val snap = getAccountSnapshot(p, authStore)
            if (!snap.isComplete || snap.generation != expGen || !snap.binding.equals(expBind, ignoreCase = true)) {
                return false
            }
        }
        val ed = p.edit()
        ed.putBoolean(KEY_IS_RUNNING, isRunning)
        ed.putInt(KEY_CURRENT, current)
        ed.putInt(KEY_TOTAL, total)
        ed.putString(KEY_CURRENT_FILE, currentFile)
        if (lastStatus.isNotEmpty()) ed.putString(KEY_LAST_STATUS, lastStatus)
        ed.putString(KEY_LAST_ERROR, lastError)
        if (backedUpDelta > 0) {
            ed.putInt(KEY_BACKED_UP_COUNT, p.getInt(KEY_BACKED_UP_COUNT, 0) + backedUpDelta)
        }
        if (markSyncCompleted) {
            ed.putLong(KEY_LAST_SYNC_AT, System.currentTimeMillis())
        }
        ed.apply()
        return true
    }

    @Synchronized
    fun updateProgress(
        ctx: Context,
        isRunning: Boolean,
        current: Int = 0,
        total: Int = 0,
        currentFile: String = "",
        lastStatus: String = "",
        lastError: String = "",
        backedUpDelta: Int = 0,
        markSyncCompleted: Boolean = false,
        expectedGeneration: Long? = null,
        expectedBinding: String? = null
    ): Boolean = updateProgress(
        p = prefs(ctx),
        isRunning = isRunning,
        current = current,
        total = total,
        currentFile = currentFile,
        lastStatus = lastStatus,
        lastError = lastError,
        backedUpDelta = backedUpDelta,
        markSyncCompleted = markSyncCompleted,
        expectedGeneration = expectedGeneration,
        expectedBinding = expectedBinding,
        authStore = authStore(ctx)
    )

    @Synchronized
    internal fun clearLastError(p: SharedPreferences): Boolean {
        val prevErr = p.getString(KEY_LAST_ERROR, "") ?: ""
        val prevStatus = p.getString(KEY_LAST_STATUS, "") ?: ""
        val ed = p.edit().putString(KEY_LAST_ERROR, "")
        if (prevErr.isNotBlank() && (
                prevStatus.contains("中断") ||
                    prevStatus.contains("异常") ||
                    prevStatus.contains("繁忙") ||
                    prevStatus.contains("波动") ||
                    prevStatus.contains("不稳定") ||
                    prevStatus.contains("暂停") ||
                    prevStatus.contains("暂时无法")
                )
        ) {
            ed.putString(KEY_LAST_STATUS, "")
        }
        ed.apply()
        return true
    }

    @Synchronized
    fun clearLastError(ctx: Context): Boolean = clearLastError(prefs(ctx))

    fun getCachedSha1(ctx: Context, cacheKey: String): String? = hashPrefs(ctx).getString(cacheKey, null)

    fun putCachedSha1(ctx: Context, cacheKey: String, sha1Hex: String) {
        hashPrefs(ctx).edit().putString(cacheKey, sha1Hex).apply()
    }

    fun putCachedSha1Batch(ctx: Context, entries: Map<String, String>) {
        if (entries.isEmpty()) return
        val editor = hashPrefs(ctx).edit()
        for ((k, v) in entries) {
            editor.putString(k, v)
        }
        editor.apply()
    }

    private fun uploadedCacheKey(binding: String, cacheKey: String): String =
        "up:${binding.trim().lowercase(Locale.ROOT)}:$cacheKey"

    fun isUploadedAsset(ctx: Context, binding: String, cacheKey: String): Boolean {
        if (binding.isBlank()) return false
        return hashPrefs(ctx).getBoolean(uploadedCacheKey(binding, cacheKey), false)
    }

    private fun deletedSkipKey(binding: String, cacheKey: String): String =
        "skipdel:${binding.trim().lowercase(Locale.ROOT)}:$cacheKey"

    /**
     * 本地照片命中本人删除黑名单时记下「修订号:时间」标记（见 DeletedChecksumGate.shouldSkip）；
     * 服务端修订号变化或超过 TTL 即失效并重新核对，恢复或清除后可再次备份。
     */
    fun getDeletedSkipMarker(ctx: Context, binding: String, cacheKey: String): String? {
        if (binding.isBlank()) return null
        return try {
            hashPrefs(ctx).getString(deletedSkipKey(binding, cacheKey), null)
        } catch (_: ClassCastException) {
            null
        }
    }

    fun putDeletedSkipMarkers(ctx: Context, binding: String, cacheKeys: Collection<String>, marker: String) {
        if (binding.isBlank() || cacheKeys.isEmpty()) return
        val editor = hashPrefs(ctx).edit()
        for (k in cacheKeys) {
            editor.putString(deletedSkipKey(binding, k), marker)
        }
        editor.apply()
    }

    fun markUploadedAssetsBatch(ctx: Context, binding: String, cacheKeys: Collection<String>) {
        if (binding.isBlank() || cacheKeys.isEmpty()) return
        val editor = hashPrefs(ctx).edit()
        for (k in cacheKeys) {
            editor.putBoolean(uploadedCacheKey(binding, k), true)
        }
        editor.apply()
    }

    @Synchronized
    fun toStatusJson(ctx: Context, hasPermission: Boolean): JSONObject {
        val p = prefs(ctx)
        val snap = getAccountSnapshot(ctx)
        var isRunning = p.getBoolean(KEY_IS_RUNNING, false)
        if (isRunning && (!snap.isComplete || !ActiveBackupRegistry.hasActiveGeneration(snap.generation, snap.binding))) {
            // Self-heal stale isRunning flag left behind if OS/WorkManager killed a previous worker process
            isRunning = false
            val staleStatus = p.getString(KEY_LAST_STATUS, "") ?: ""
            val healedStatus = if (staleStatus.contains("正在")) "上次同步被系统中断，点击立即续传" else staleStatus
            p.edit()
                .putBoolean(KEY_IS_RUNNING, false)
                .putString(KEY_LAST_STATUS, healedStatus)
                .apply()
        }
        val bucketsArr = JSONArray()
        getSelectedBuckets(ctx).forEach { bucketsArr.put(it) }
        return JSONObject().apply {
            put("appVersion", BuildConfig.VERSION_NAME)
            put("appVersionCode", BuildConfig.VERSION_CODE)
            put("serverUrl", getServerUrl(ctx))
            put("hasApiKey", snap.isComplete)
            put("immichEmail", if (snap.isComplete) snap.immichEmail else "")
            put("accountGeneration", snap.generation)
            put("enabled", snap.enabled)
            put("wifiOnly", isWifiOnly(ctx))
            put("chargingOnly", isChargingOnly(ctx))
            put("selectedBuckets", bucketsArr)
            put("hasPermission", hasPermission)
            put("isRunning", isRunning)
            put("current", p.getInt(KEY_CURRENT, 0))
            put("total", p.getInt(KEY_TOTAL, 0))
            put("currentFile", p.getString(KEY_CURRENT_FILE, "") ?: "")
            put("backedUpCount", p.getInt(KEY_BACKED_UP_COUNT, 0))
            put("lastSyncAt", p.getLong(KEY_LAST_SYNC_AT, 0L))
            put("lastStatus", getEffectiveLastStatus(p))
            put("lastError", getEffectiveLastError(p))
            put("revocationPersistenceFailed", isRevocationPersistenceFailed(p))
        }
    }
}
