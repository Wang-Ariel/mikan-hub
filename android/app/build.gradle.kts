plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 优先级：环境变量 > -Pmikanhub.* > -Porangehub.*（改名前的属性名，保留兼容） > 默认值
fun cfg(envKey: String, propKey: String, defaultVal: String): String {
    val fromEnv = System.getenv(envKey)?.trim()
    if (!fromEnv.isNullOrEmpty()) return fromEnv
    val propKeys = listOf(propKey.replaceFirst("orangehub.", "mikanhub."), propKey).distinct()
    for (key in propKeys) {
        val fromProp = (project.findProperty(key) as? String)?.trim()
        if (!fromProp.isNullOrEmpty()) return fromProp
    }
    return defaultVal
}

fun escapeForBuildConfigString(value: String): String {
    return value.replace("\\", "\\\\").replace("\"", "\\\"")
}

val hostRe = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
val appIdRe = Regex("^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$")
val schemeRe = Regex("^[a-z][a-z0-9+.-]{1,31}$")

val appId = cfg("ANDROID_APPLICATION_ID", "orangehub.applicationId", "org.orangehub.app")
// 历史品牌名（含旧 keystore env 里的 APP_NAME=Orange Hub）不算自定义名称，统一回落到 Mikan Hub
val legacyAppNames = setOf("family hub", "family file relay", "pingvin share", "orange hub")
// docker run --env-file 会保留引号（APP_NAME="Orange Hub"），与 release-android.sh 解析 keystore env 的方式对齐先去掉外层引号
val appName = cfg("APP_NAME", "orangehub.appName", "Mikan Hub")
    .removeSurrounding("\"").removeSurrounding("'").trim()
    .let { if (it.isEmpty() || it.lowercase() in legacyAppNames) "Mikan Hub" else it }
val hubBaseHost = cfg("HUB_BASE_HOST", "orangehub.hubBaseHost", "hub.example.com").lowercase()
val photosBaseHost = cfg("PHOTOS_BASE_HOST", "orangehub.photosBaseHost", "").lowercase()
val immichEnabled = cfg(
    "ENABLE_IMMICH",
    "orangehub.immichEnabled",
    if (photosBaseHost.isNotEmpty()) "true" else "false"
).equals("true", ignoreCase = true) && photosBaseHost.isNotEmpty()
val mobileUrlScheme = cfg("MOBILE_URL_SCHEME", "orangehub.mobileUrlScheme", "orangehub").lowercase()
val notificationUriScheme = cfg("NOTIFICATION_URI_SCHEME", "orangehub.notificationUriScheme", "orangehub-notif").lowercase()
val launcherActivityAlias = cfg("ANDROID_LAUNCHER_ACTIVITY_ALIAS", "orangehub.launcherActivityAlias", "org.orangehub.app.LauncherActivity")

require(appIdRe.matches(appId)) { "Invalid ANDROID_APPLICATION_ID: $appId" }
require(hostRe.matches(hubBaseHost)) { "Invalid HUB_BASE_HOST: $hubBaseHost" }
require(photosBaseHost.isEmpty() || hostRe.matches(photosBaseHost)) { "Invalid PHOTOS_BASE_HOST: $photosBaseHost" }
require(schemeRe.matches(mobileUrlScheme)) { "Invalid MOBILE_URL_SCHEME: $mobileUrlScheme" }
require(schemeRe.matches(notificationUriScheme)) { "Invalid NOTIFICATION_URI_SCHEME: $notificationUriScheme" }
require(Regex("^[A-Za-z_][A-Za-z0-9_]*(\\.[A-Za-z_][A-Za-z0-9_]*)+$").matches(launcherActivityAlias)) {
    "Invalid ANDROID_LAUNCHER_ACTIVITY_ALIAS: $launcherActivityAlias"
}

val resolvedKeystorePath = System.getenv("ANDROID_KEYSTORE")?.trim()?.takeIf { it.isNotEmpty() }
    ?: System.getenv("FAMILYHUB_KEYSTORE")?.trim().orEmpty()
val resolvedKeystorePass = System.getenv("ANDROID_KEYSTORE_PASS")?.takeIf { it.isNotEmpty() }
    ?: System.getenv("FAMILYHUB_KEYSTORE_PASS").orEmpty()
val resolvedKeyAlias = System.getenv("ANDROID_KEY_ALIAS")?.trim()?.takeIf { it.isNotEmpty() }
    ?: System.getenv("FAMILYHUB_KEY_ALIAS")?.trim()?.takeIf { it.isNotEmpty() }
    ?: "orangehub"
val resolvedKeyPass = System.getenv("ANDROID_KEY_PASS")?.takeIf { it.isNotEmpty() }
    ?: System.getenv("FAMILYHUB_KEY_PASS").orEmpty()

val baseVersionCode = 5
val versionCodeOffsetRaw = cfg("ANDROID_VERSION_CODE_OFFSET", "orangehub.versionCodeOffset", "0")
val versionCodeOffset = versionCodeOffsetRaw.takeIf { Regex("^[0-9]+$").matches(it) }?.toIntOrNull()
    ?: throw GradleException(
        "Invalid ANDROID_VERSION_CODE_OFFSET / orangehub.versionCodeOffset: '$versionCodeOffsetRaw' (must be a non-negative integer)"
    )
val versionCodeOverrideRaw = cfg("ANDROID_VERSION_CODE_OVERRIDE", "orangehub.versionCodeOverride", "")
val effectiveVersionCode: Int = if (versionCodeOverrideRaw.isNotEmpty()) {
    versionCodeOverrideRaw.takeIf { Regex("^[1-9][0-9]*$").matches(it) }?.toIntOrNull()
        ?: throw GradleException(
            "Invalid ANDROID_VERSION_CODE_OVERRIDE / orangehub.versionCodeOverride: '$versionCodeOverrideRaw' (must be a positive integer)"
        )
} else {
    val computed = baseVersionCode.toLong() + versionCodeOffset.toLong()
    if (computed <= 0L || computed > Int.MAX_VALUE.toLong()) {
        throw GradleException(
            "Computed versionCode out of valid positive 32-bit range: base=$baseVersionCode + offset=$versionCodeOffset"
        )
    }
    computed.toInt()
}

val manifestOverlayDir = System.getenv("ANDROID_MANIFEST_OVERLAY_DIR")?.trim().orEmpty()

android {
    namespace = "org.orangehub.app"
    compileSdk = 34

    defaultConfig {
        applicationId = appId
        minSdk = 26
        targetSdk = 34
        versionCode = effectiveVersionCode
        versionName = "0.1.4"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        // Single source of truth for app_name (duplicate removed from res/values/strings.xml)
        resValue("string", "app_name", appName)
        // 系统分享菜单入口统一叫「小橘传书」（主 App 名称仍由 app_name 决定）
        resValue("string", "drop_share_label", "小橘传书")
        // 静态快捷方式 res/xml/shortcuts.xml 的 targetPackage 引用它，随 ANDROID_APPLICATION_ID 变化（res 资源文件里不能用 applicationId 占位符）
        resValue("string", "drop_shortcut_target_package", appId)
        manifestPlaceholders["hubBaseHost"] = hubBaseHost
        manifestPlaceholders["mobileUrlScheme"] = mobileUrlScheme
        manifestPlaceholders["launcherActivityAlias"] = launcherActivityAlias

        buildConfigField("String", "HUB_BASE_HOST", "\"${escapeForBuildConfigString(hubBaseHost)}\"")
        buildConfigField("String", "HUB_BASE_URL", "\"https://${escapeForBuildConfigString(hubBaseHost)}\"")
        buildConfigField("String", "PHOTOS_BASE_HOST", "\"${escapeForBuildConfigString(photosBaseHost)}\"")
        buildConfigField(
            "String",
            "PHOTOS_BASE_URL",
            if (photosBaseHost.isNotEmpty()) "\"https://${escapeForBuildConfigString(photosBaseHost)}\"" else "\"\""
        )
        buildConfigField("boolean", "IMMICH_ENABLED", immichEnabled.toString())
        buildConfigField("String", "MOBILE_URL_SCHEME", "\"${escapeForBuildConfigString(mobileUrlScheme)}\"")
        buildConfigField("String", "NOTIFICATION_URI_SCHEME", "\"${escapeForBuildConfigString(notificationUriScheme)}\"")
    }

    sourceSets {
        // Optional private manifest overlay is merged into buildType sourceSets (never replaces main manifest)
        if (manifestOverlayDir.isNotEmpty()) {
            val overlayManifest = file("$manifestOverlayDir/AndroidManifest.xml")
            if (overlayManifest.isFile) {
                getByName("release").manifest.srcFile(overlayManifest)
                getByName("debug").manifest.srcFile(overlayManifest)
            }
        }
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        create("release") {
            if (resolvedKeystorePath.isNotEmpty()) {
                storeFile = file(resolvedKeystorePath)
                storePassword = resolvedKeystorePass
                keyAlias = resolvedKeyAlias
                keyPassword = resolvedKeyPass
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (resolvedKeystorePath.isNotEmpty()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

val validateReleaseConfig = tasks.register("validateReleaseConfig") {
    doLast {
        if (hubBaseHost == "hub.example.com" || hubBaseHost.endsWith(".example.com") || hubBaseHost.endsWith(".example.test")) {
            throw GradleException(
                "Release build refused: HUB_BASE_HOST ($hubBaseHost) is a placeholder domain. Set HUB_BASE_HOST to your real deployment domain."
            )
        }
        if (resolvedKeystorePath.isEmpty() || !file(resolvedKeystorePath).isFile) {
            throw GradleException(
                "Release build refused: ANDROID_KEYSTORE (or FAMILYHUB_KEYSTORE) must point to an existing release keystore file."
            )
        }
    }
}

tasks.matching { it.name == "assembleRelease" || it.name == "bundleRelease" || it.name == "packageRelease" }.configureEach {
    dependsOn(validateReleaseConfig)
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("androidx.work:work-runtime-ktx:2.9.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")

    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:core-ktx:1.6.1")
}
