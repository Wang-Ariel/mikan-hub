package org.orangehub.app

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Instrumented Android WebView device test for B1:
 * Verifies that WebViewCompat.addWebMessageListener + OriginGuard.authorizeWebMessage
 * blocks subframes from invoking privileged native operations while allowing the
 * authenticated main frame on the exact trusted HTTPS origin.
 */
@RunWith(AndroidJUnit4::class)
class WebViewBridgeSecurityTest {

    @SuppressLint("SetJavaScriptEnabled")
    @Test
    fun subframeCannotInvokePrivilegedOperationsViaWebMessageListener() {
        assertTrue(
            "Device WebView must support WEB_MESSAGE_LISTENER",
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        )

        val privilegedCallsFromSubframe = AtomicInteger(0)
        val privilegedCallsFromMainFrame = AtomicInteger(0)
        val subframeMessageRejectedCount = AtomicInteger(0)
        val subframeSawChannel = AtomicBoolean(false)
        val subframeProbeReceived = CountDownLatch(1)
        val subframeMessageRejectedLatch = CountDownLatch(1)
        val mainFrameReplyReceived = CountDownLatch(1)
        val legacyBridgePresent = AtomicBoolean(true)

        val instrumentation = InstrumentationRegistry.getInstrumentation()
        lateinit var webView: WebView

        instrumentation.runOnMainSync {
            val ctx = ApplicationProvider.getApplicationContext<android.content.Context>()
            webView = WebView(ctx).apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
            }

            WebViewCompat.addWebMessageListener(
                webView,
                OriginGuard.CHANNEL_NAME,
                setOf(OriginGuard.BASE_URL)
            ) { view, message, sourceOrigin, isMainFrame, replyProxy ->
                val raw = message.data ?: ""
                if (!OriginGuard.authorizeWebMessage(sourceOrigin.toString(), isMainFrame, view.url)) {
                    if (!isMainFrame) {
                        subframeMessageRejectedCount.incrementAndGet()
                        subframeMessageRejectedLatch.countDown()
                    }
                    return@addWebMessageListener
                }
                val req = JSONObject(raw)
                val method = req.optString("method")
                if (method == "__test_subframe_probe__") {
                    val args = req.optJSONObject("args")
                    subframeSawChannel.set(args?.optBoolean("hasChannel", false) == true)
                    subframeProbeReceived.countDown()
                    return@addWebMessageListener
                }
                if (method == "getPendingSharedFiles" || method == "configurePhotoBackup") {
                    if (!isMainFrame) {
                        privilegedCallsFromSubframe.incrementAndGet()
                    } else {
                        privilegedCallsFromMainFrame.incrementAndGet()
                        replyProxy.postMessage(
                            JSONObject()
                                .put("id", req.optString("id"))
                                .put("ok", true)
                                .put("result", "[]")
                                .toString()
                        )
                        mainFrameReplyReceived.countDown()
                    }
                }
            }

            val html = """
                <!doctype html>
                <html>
                  <body>
                    <script>
                      window.__HAS_LEGACY__ = Boolean(window.AndroidBridge);
                      window.addEventListener("message", function (ev) {
                        if (ev && ev.data && ev.data.type === "subframe-probe-executed") {
                          if (window.FamilyHubNativeChannel) {
                            window.FamilyHubNativeChannel.postMessage(JSON.stringify({
                              id: "probe-1",
                              method: "__test_subframe_probe__",
                              args: {
                                hasChannel: Boolean(ev.data.hasChannel),
                                attempted: Boolean(ev.data.attempted)
                              }
                            }));
                          }
                        }
                      });
                    </script>
                    <iframe id="sub" srcdoc="
                      <script>
                        var hasChan = Boolean(window.FamilyHubNativeChannel);
                        var attempted = false;
                        try {
                          if (hasChan) {
                            attempted = true;
                            window.FamilyHubNativeChannel.postMessage(JSON.stringify({
                              id: 'sub-1',
                              method: 'configurePhotoBackup',
                              args: { apiKey: 'evil', immichEmail: 'evil@example.com', enabled: true }
                            }));
                          }
                        } catch (e) {}
                        window.parent.postMessage({
                          type: 'subframe-probe-executed',
                          hasChannel: hasChan,
                          attempted: attempted
                        }, '*');
                      </script>
                    "></iframe>
                    <script>
                      if (window.FamilyHubNativeChannel) {
                        window.FamilyHubNativeChannel.postMessage(JSON.stringify({
                          id: 'main-1',
                          method: 'getPendingSharedFiles',
                          args: {}
                        }));
                      }
                    </script>
                  </body>
                </html>
            """.trimIndent()

            webView.loadDataWithBaseURL(
                OriginGuard.BASE_URL,
                html,
                "text/html",
                "utf-8",
                "${OriginGuard.BASE_URL}/"
            )
        }

        assertTrue("Main frame authorized call should complete", mainFrameReplyReceived.await(10, TimeUnit.SECONDS))
        assertTrue(
            "Independent subframe probe MUST confirm srcdoc iframe script actually executed (no vacuous pass)",
            subframeProbeReceived.await(10, TimeUnit.SECONDS)
        )
        if (subframeSawChannel.get()) {
            assertTrue(
                "When bridge channel is exposed to subframe, its message MUST reach listener and be explicitly rejected by OriginGuard",
                subframeMessageRejectedLatch.await(5, TimeUnit.SECONDS)
            )
            assertTrue(
                "At least one subframe message must be explicitly rejected",
                subframeMessageRejectedCount.get() >= 1
            )
        }

        val checkLegacyLatch = CountDownLatch(1)
        instrumentation.runOnMainSync {
            webView.evaluateJavascript("Boolean(window.AndroidBridge)") { value ->
                legacyBridgePresent.set(value == "true")
                checkLegacyLatch.countDown()
            }
        }
        assertTrue(checkLegacyLatch.await(5, TimeUnit.SECONDS))

        assertFalse("Legacy AndroidBridge must not exist in hardened build", legacyBridgePresent.get())
        assertEquals("Subframe must NEVER execute privileged native operations", 0, privilegedCallsFromSubframe.get())
        assertEquals("Authorized main frame call should execute once", 1, privilegedCallsFromMainFrame.get())

        instrumentation.runOnMainSync {
            webView.destroy()
        }
    }

    /**
     * Instrumented MainActivity recreation test for R3-M3:
     * Recreates MainActivity while a pending unknown-sources APK install is saved,
     * verifies permission return launches installer only when signature matches, and
     * rejects a wrong signer BEFORE installer launch without blocking subsequent updates.
     */
    @Test
    fun mainActivityRecreationVerifiesPermissionReturnAndRejectsWrongSigner() {
        val installerLaunchCount = AtomicInteger(0)
        val allowPermission = AtomicBoolean(false)
        val signerValid = AtomicBoolean(false)

        MainActivity.testCanRequestPackageInstallsOverride = { allowPermission.get() }
        MainActivity.testVerifyApkSignatureOverride = { signerValid.get() }
        MainActivity.testLaunchInstallerOverride = { installerLaunchCount.incrementAndGet() }

        try {
            val apkBytes = "PK\u0003\u0004instrumented-r3m3-apk-bytes".toByteArray()
            val sha = MessageDigest.getInstance("SHA-256").digest(apkBytes).joinToString("") { "%02x".format(it) }

            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                // Stage and mark pending permission in initial MainActivity instance
                scenario.onActivity { act ->
                    val att = act.apkUpdateCoordinator.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)
                    assertNotNull(att)
                    att!!.tempFile.writeBytes(apkBytes)
                    val art = act.apkUpdateCoordinator.promoteVerified(att, sha)
                    act.apkUpdateCoordinator.markPendingPermission(art)
                }

                // 1. Recreate MainActivity -> simulate permission granted + WRONG signer
                // Recreate directly from RESUMED so MainActivity receives exactly one recreated onResume()
                // (testing R3-M3 first-resume preservation) rather than ActivityScenario's CREATED->STARTED
                // helper activities triggering a second false-permission onResume() that discards as orphaned.
                allowPermission.set(false) // keep false during recreate so first recreated onResume preserves pending record
                scenario.recreate()

                allowPermission.set(true)
                signerValid.set(false)
                scenario.onActivity { act ->
                    val outcome = act.apkInstallFlowController.onInstallPermissionResult()
                    assertEquals(ApkInstallFlowOutcome.VERIFICATION_FAILED, outcome)
                    assertEquals("Wrong signer must never launch installer", 0, installerLaunchCount.get())
                    assertFalse(
                        "Failed signer verification must clear pending state",
                        act.apkUpdateCoordinator.isDownloadingOrPending()
                    )
                }

                // 2. Stage again, recreate MainActivity -> simulate permission granted + VALID signer
                allowPermission.set(false)
                scenario.onActivity { act ->
                    val att2 = act.apkUpdateCoordinator.tryBeginAttempt("FamilyHub-v2.1.2.apk", sha)
                    assertNotNull("Subsequent attempt must not be blocked", att2)
                    att2!!.tempFile.writeBytes(apkBytes)
                    val art2 = act.apkUpdateCoordinator.promoteVerified(att2, sha)
                    act.apkUpdateCoordinator.markPendingPermission(art2)
                }

                scenario.recreate()

                allowPermission.set(true)
                signerValid.set(true)
                scenario.onActivity { act ->
                    val outcome = act.apkInstallFlowController.onInstallPermissionResult()
                    assertEquals(ApkInstallFlowOutcome.INSTALLER_LAUNCHED, outcome)
                    assertEquals("Valid signer must launch installer once", 1, installerLaunchCount.get())
                    assertFalse(act.apkUpdateCoordinator.isDownloadingOrPending())
                }
            }
        } finally {
            MainActivity.testCanRequestPackageInstallsOverride = null
            MainActivity.testVerifyApkSignatureOverride = null
            MainActivity.testLaunchInstallerOverride = null
        }
    }

    /**
     * Instrumented Android WebView test for Codex B1:
     * Even if an untrusted hosted artifact URL (/a/evil-artifact/) were loaded as the main document,
     * OriginGuard.authorizeWebMessage MUST reject its bridge messages (including pending shared files).
     */
    @SuppressLint("SetJavaScriptEnabled")
    @Test
    fun hostedArtifactDocumentCannotInvokePrivilegedOperations() {
        assertTrue(
            "Device WebView must support WEB_MESSAGE_LISTENER",
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        )

        val privilegedCallsFromArtifact = AtomicInteger(0)
        val messageObserved = CountDownLatch(1)
        val observedMethod = java.util.concurrent.atomic.AtomicReference<String>("")
        val observedUrl = java.util.concurrent.atomic.AtomicReference<String>("")

        val instrumentation = InstrumentationRegistry.getInstrumentation()
        lateinit var webView: WebView

        instrumentation.runOnMainSync {
            val ctx = ApplicationProvider.getApplicationContext<android.content.Context>()
            webView = WebView(ctx).apply {
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
            }

            WebViewCompat.addWebMessageListener(
                webView,
                OriginGuard.CHANNEL_NAME,
                setOf(OriginGuard.BASE_URL)
            ) { view, message, sourceOrigin, isMainFrame, _ ->
                val rawReq = JSONObject(message.data ?: "{}")
                observedMethod.set(rawReq.optString("method"))
                observedUrl.set(view.url ?: "")
                messageObserved.countDown()
                if (!OriginGuard.authorizeWebMessage(sourceOrigin.toString(), isMainFrame, view.url)) {
                    return@addWebMessageListener
                }
                if (rawReq.optString("method") == "getPendingSharedFiles") {
                    privilegedCallsFromArtifact.incrementAndGet()
                }
            }

            val artifactHtml = """
                <!doctype html>
                <html><body><script>
                  window.__ARTIFACT_SCRIPT_RAN__ = true;
                  if (window.FamilyHubNativeChannel) {
                    window.FamilyHubNativeChannel.postMessage(JSON.stringify({
                      id: 'art-1',
                      method: 'getPendingSharedFiles',
                      args: {}
                    }));
                  }
                </script></body></html>
            """.trimIndent()

            webView.loadDataWithBaseURL(
                "${OriginGuard.BASE_URL}/a/untrusted-artifact/",
                artifactHtml,
                "text/html",
                "utf-8",
                "${OriginGuard.BASE_URL}/a/untrusted-artifact/"
            )
        }

        assertTrue(
            "Hosted /a/ artifact script MUST execute and post a bridge message within timeout",
            messageObserved.await(5, TimeUnit.SECONDS)
        )
        val scriptRan = AtomicBoolean(false)
        val scriptCheckLatch = CountDownLatch(1)
        instrumentation.runOnMainSync {
            webView.evaluateJavascript("Boolean(window.__ARTIFACT_SCRIPT_RAN__)") { value ->
                scriptRan.set(value == "true")
                scriptCheckLatch.countDown()
            }
        }
        assertTrue(
            "Artifact script execution probe must complete within timeout",
            scriptCheckLatch.await(5, TimeUnit.SECONDS)
        )
        assertTrue("Artifact inline script must have actually executed", scriptRan.get())
        assertEquals("Observed attempted method should be getPendingSharedFiles", "getPendingSharedFiles", observedMethod.get())
        assertTrue(
            "Observed document URL should be under /a/untrusted-artifact/",
            observedUrl.get().contains("/a/untrusted-artifact/")
        )
        assertEquals(
            "Hosted /a/ artifact MUST NEVER invoke privileged native operations",
            0,
            privilegedCallsFromArtifact.get()
        )

        instrumentation.runOnMainSync {
            webView.destroy()
        }
    }
}
