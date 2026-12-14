package org.orangehub.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject

object NotificationPrefs {
    private const val PREFS_NAME = "family_hub_notifications"
    private const val KEY_SERVER_URL = "server_url"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_DEVICE_TOKEN = "device_token"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_INSTANT_MODE = "instant_mode"
    private const val KEY_LAST_EVENT_ID = "last_event_id"
    private const val KEY_SERVICE_RUNNING = "service_running"
    private const val KEY_LAST_ERROR = "last_error"
    private const val KEY_LAST_CLEAR_REASON = "last_clear_reason"
    private const val KEY_LAST_CLEAR_AT = "last_clear_at"
    private const val KEY_DEEPLINK_HMAC_KEY = "deeplink_hmac_key_hex"
    private const val KEY_NOTIF_POSTING_ID = "notif_posting_id"
    private const val KEY_DEFERRED_OAUTH_DEEPLINK = "deferred_oauth_deeplink_v1"

    private fun prefs(ctx: Context): SharedPreferences =
        ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun getServerUrl(ctx: Context): String = getServerUrl(prefs(ctx))

    internal fun getServerUrl(sp: SharedPreferences): String {
        val raw = sp.getString(KEY_SERVER_URL, OriginGuard.BASE_URL)?.trim()?.trimEnd('/')
        return if (OriginGuard.isTrustedBaseOrigin(raw)) raw!! else OriginGuard.BASE_URL
    }

    fun getDeviceId(ctx: Context): String = prefs(ctx).getString(KEY_DEVICE_ID, "") ?: ""
    fun getDeviceToken(ctx: Context): String = prefs(ctx).getString(KEY_DEVICE_TOKEN, "") ?: ""
    fun isEnabled(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_ENABLED, false)
    fun isInstantMode(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_INSTANT_MODE, true)
    fun getLastEventId(ctx: Context): Long = prefs(ctx).getLong(KEY_LAST_EVENT_ID, 0L)
    fun isServiceRunning(ctx: Context): Boolean = prefs(ctx).getBoolean(KEY_SERVICE_RUNNING, false)
    fun getLastError(ctx: Context): String = prefs(ctx).getString(KEY_LAST_ERROR, "") ?: ""

    fun isRegistered(ctx: Context): Boolean = isRegistered(prefs(ctx))

    internal fun isRegistered(sp: SharedPreferences): Boolean {
        val id = sp.getString(KEY_DEVICE_ID, "") ?: ""
        val tok = sp.getString(KEY_DEVICE_TOKEN, "") ?: ""
        return id.isNotBlank() && tok.isNotBlank()
    }

    fun saveConfig(
        ctx: Context,
        serverUrl: String? = null,
        deviceId: String? = null,
        deviceToken: String? = null,
        enabled: Boolean? = null,
        instantMode: Boolean? = null,
        clearCredentials: Boolean = false,
        clearAuditReason: String? = null
    ): Boolean = saveConfig(
        sp = prefs(ctx),
        serverUrl = serverUrl,
        deviceId = deviceId,
        deviceToken = deviceToken,
        enabled = enabled,
        instantMode = instantMode,
        clearCredentials = clearCredentials,
        clearAuditReason = clearAuditReason
    )

    internal fun saveConfig(
        sp: SharedPreferences,
        serverUrl: String? = null,
        deviceId: String? = null,
        deviceToken: String? = null,
        enabled: Boolean? = null,
        instantMode: Boolean? = null,
        clearCredentials: Boolean = false,
        clearAuditReason: String? = null
    ): Boolean {
        val e = sp.edit()
        if (serverUrl != null && serverUrl.isNotBlank() && OriginGuard.isTrustedBaseOrigin(serverUrl)) {
            e.putString(KEY_SERVER_URL, serverUrl.trim().trimEnd('/'))
        }
        if (clearCredentials) {
            e.remove(KEY_DEVICE_ID)
            e.remove(KEY_DEVICE_TOKEN)
            e.remove(KEY_DEFERRED_OAUTH_DEEPLINK)
            e.putBoolean(KEY_ENABLED, false)
            e.putLong(KEY_LAST_EVENT_ID, 0L)
            e.putBoolean(KEY_SERVICE_RUNNING, false)
            e.putString(KEY_LAST_ERROR, "")
            if (!clearAuditReason.isNullOrBlank()) {
                e.putString(KEY_LAST_CLEAR_REASON, clearAuditReason.trim())
                e.putLong(KEY_LAST_CLEAR_AT, System.currentTimeMillis())
            }
        } else {
            val prevId = sp.getString(KEY_DEVICE_ID, "") ?: ""
            val nextId = deviceId?.trim()
            if (nextId != null) {
                e.putString(KEY_DEVICE_ID, nextId)
                if (nextId != prevId) {
                    e.putLong(KEY_LAST_EVENT_ID, 0L)
                }
            }
            if (deviceToken != null) {
                e.putString(KEY_DEVICE_TOKEN, deviceToken.trim())
                e.putLong(KEY_LAST_EVENT_ID, 0L)
            }
            if (enabled != null) e.putBoolean(KEY_ENABLED, enabled)
        }
        if (instantMode != null) e.putBoolean(KEY_INSTANT_MODE, instantMode)
        return e.commit()
    }

    fun updateLastEventId(ctx: Context, eventId: Long) {
        if (eventId > getLastEventId(ctx)) {
            prefs(ctx).edit().putLong(KEY_LAST_EVENT_ID, eventId).apply()
        }
    }

    fun setServiceState(ctx: Context, running: Boolean, error: String? = null) {
        val e = prefs(ctx).edit().putBoolean(KEY_SERVICE_RUNNING, running)
        if (error != null) e.putString(KEY_LAST_ERROR, error)
        e.apply()
    }

    @Synchronized
    fun getOrCreateDeepLinkHmacKey(ctx: Context): ByteArray = getOrCreateDeepLinkHmacKey(prefs(ctx))

    @Synchronized
    internal fun getOrCreateDeepLinkHmacKey(sp: SharedPreferences): ByteArray {
        val existingHex = sp.getString(KEY_DEEPLINK_HMAC_KEY, null)?.trim()
        val existingBytes = NotificationIntentSigner.decodeHex(existingHex)
        if (existingBytes != null && existingBytes.size == NotificationIntentSigner.KEY_LENGTH_BYTES) {
            return existingBytes
        }
        val fresh = NotificationIntentSigner.generateKeyBytes()
        sp.edit().putString(KEY_DEEPLINK_HMAC_KEY, NotificationIntentSigner.encodeHex(fresh)).commit()
        return fresh
    }

    @Synchronized
    fun allocateNotificationPostingId(ctx: Context): Int = allocateNotificationPostingId(prefs(ctx))

    @Synchronized
    internal fun allocateNotificationPostingId(sp: SharedPreferences): Int {
        val prev = sp.getInt(KEY_NOTIF_POSTING_ID, 0)
        val next = NotificationDeepLinkIds.nextPostingId(prev)
        sp.edit().putInt(KEY_NOTIF_POSTING_ID, next).commit()
        return next
    }

    fun clearDeferredOAuthDeepLink(ctx: Context): Boolean = clearDeferredOAuthDeepLink(prefs(ctx))

    internal fun clearDeferredOAuthDeepLink(sp: SharedPreferences): Boolean {
        return sp.edit().remove(KEY_DEFERRED_OAUTH_DEEPLINK).commit()
    }

    fun deferredOAuthTargetStore(
        ctx: Context,
        baseOrigin: String = OriginGuard.BASE_URL
    ): DeferredOAuthTargetStore = deferredOAuthTargetStore(prefs(ctx), baseOrigin)

    internal fun deferredOAuthTargetStore(
        sp: SharedPreferences,
        baseOrigin: String = OriginGuard.BASE_URL
    ): DeferredOAuthTargetStore = object : DeferredOAuthTargetStore {
        override fun save(record: DeferredOAuthDeepLinkRecord): Boolean {
            val nowMs = System.currentTimeMillis()
            if (!NotificationDeepLinkController.isValidDeferredRecord(record, nowMs, baseOrigin)) {
                return false
            }
            val json = JSONObject().apply {
                put("target", record.canonicalTarget)
                put("replayToken", record.replayToken)
                put("savedAtMs", record.savedAtMs)
                put("loginAttemptId", record.loginAttemptId)
                put("deliveryAttempts", record.deliveryAttempts)
            }.toString()
            if (json.toByteArray(Charsets.UTF_8).size > NotificationDeepLinkController.MAX_DEFERRED_RECORD_JSON_BYTES) {
                return false
            }
            return sp.edit().putString(KEY_DEFERRED_OAUTH_DEEPLINK, json).commit()
        }

        override fun load(): DeferredOAuthDeepLinkRecord? {
            val raw = sp.getString(KEY_DEFERRED_OAUTH_DEEPLINK, null)?.trim()
            if (raw.isNullOrEmpty()) return null
            if (raw.toByteArray(Charsets.UTF_8).size > NotificationDeepLinkController.MAX_DEFERRED_RECORD_JSON_BYTES) {
                clear()
                return null
            }
            return try {
                val obj = JSONObject(raw)
                val target = obj.optString("target", "").trim()
                val replayToken = obj.optString("replayToken", "").trim()
                val savedAtMs = obj.optLong("savedAtMs", -1L)
                val loginAttemptId = obj.optString("loginAttemptId", "").trim()
                val deliveryAttempts = obj.optInt("deliveryAttempts", 0)
                if (target.isEmpty() || replayToken.isEmpty() || savedAtMs <= 0L || loginAttemptId.isEmpty()) {
                    clear()
                    return null
                }
                DeferredOAuthDeepLinkRecord(
                    canonicalTarget = target,
                    replayToken = replayToken,
                    savedAtMs = savedAtMs,
                    loginAttemptId = loginAttemptId,
                    deliveryAttempts = deliveryAttempts
                )
            } catch (_: Exception) {
                clear()
                null
            }
        }

        override fun clear(): Boolean {
            return clearDeferredOAuthDeepLink(sp)
        }
    }

    fun toStatusJson(ctx: Context, hasPermission: Boolean): JSONObject =
        toStatusJson(prefs(ctx), hasPermission)

    internal fun toStatusJson(sp: SharedPreferences, hasPermission: Boolean): JSONObject {
        return JSONObject().apply {
            put("enabled", sp.getBoolean(KEY_ENABLED, false))
            put("instantMode", sp.getBoolean(KEY_INSTANT_MODE, true))
            put("hasPermission", hasPermission)
            put("deviceId", sp.getString(KEY_DEVICE_ID, "") ?: "")
            put("registered", isRegistered(sp))
            put("serviceRunning", sp.getBoolean(KEY_SERVICE_RUNNING, false))
            put("lastEventId", sp.getLong(KEY_LAST_EVENT_ID, 0L))
            put("lastError", sp.getString(KEY_LAST_ERROR, "") ?: "")
            put("lastClearReason", sp.getString(KEY_LAST_CLEAR_REASON, "") ?: "")
            put("lastClearAt", sp.getLong(KEY_LAST_CLEAR_AT, 0L))
        }
    }
}
