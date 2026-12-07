package app.rgw.woyomi

import android.app.Activity
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import org.json.JSONTokener
import java.net.InetAddress

object AndroidDomRenderer {
    @JvmStatic
    external fun onDomResult(id: Long, html: String?, error: String?)

    private fun isAllowedHttpUri(uri: Uri?): Boolean {
        val scheme = uri?.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
        if (host.isEmpty() || host == "localhost" || host.endsWith(".localhost")) return false
        return try {
            val bare = host.removePrefix("[").removeSuffix("]")
            // Only parse literal IP addresses synchronously on the UI thread;
            // hostname DNS is already validated by the Rust caller before dispatch.
            val isIpLiteral = bare.all { it.isDigit() || it == '.' } || bare.contains(':')
            if (!isIpLiteral) return true
            val addr = InetAddress.getByName(bare)
            !(addr.isAnyLocalAddress ||
                addr.isLoopbackAddress ||
                addr.isLinkLocalAddress ||
                addr.isSiteLocalAddress ||
                addr.isMulticastAddress)
        } catch (_: Exception) {
            false
        }
    }

    @JvmStatic
    fun renderDom(activity: Activity, id: Long, url: String, waitFor: String?) {
        activity.runOnUiThread {
            try {
                if (!isAllowedHttpUri(Uri.parse(url))) {
                    onDomResult(id, null, "DOM url is not allowed")
                    return@runOnUiThread
                }

                val webView = WebView(activity.applicationContext)
                val settings = webView.settings
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                @Suppress("DEPRECATION")
                settings.allowFileAccessFromFileURLs = false
                @Suppress("DEPRECATION")
                settings.allowUniversalAccessFromFileURLs = false
                settings.userAgentString = "woyomi/0.1 (+native)"

                // Give the off-screen WebView a realistic viewport so SPAs using
                // IntersectionObserver or responsive breakpoints still render.
                webView.layout(0, 0, 1280, 720)

                val handler = Handler(Looper.getMainLooper())
                var completed = false
                var snapshotStarted = false

                fun cleanup() {
                    handler.removeCallbacksAndMessages(null)
                    try {
                        webView.stopLoading()
                        webView.loadUrl("about:blank")
                        webView.destroy()
                    } catch (_: Exception) {}
                }

                val timeoutRunnable = Runnable {
                    if (!completed) {
                        completed = true
                        cleanup()
                        onDomResult(id, null, "DOM page rendering timed out")
                    }
                }
                handler.postDelayed(timeoutRunnable, 15000)

                fun finishWithSuccess(html: String) {
                    if (completed) return
                    completed = true
                    cleanup()
                    onDomResult(id, html, null)
                }

                fun finishWithError(error: String) {
                    if (completed) return
                    completed = true
                    cleanup()
                    onDomResult(id, null, error)
                }

                fun takeSnapshot() {
                    val script = "document.documentElement ? document.documentElement.outerHTML : ''"
                    webView.evaluateJavascript(script) { jsonResult ->
                        if (completed) return@evaluateJavascript
                        try {
                            if (jsonResult.isNullOrEmpty() || jsonResult == "null") {
                                finishWithSuccess("")
                                return@evaluateJavascript
                            }
                            val tokener = JSONTokener(jsonResult)
                            val value = tokener.nextValue()
                            val html = if (value is String) value else ""
                            finishWithSuccess(html)
                        } catch (e: Exception) {
                            finishWithError("evaluate DOM: ${e.message}")
                        }
                    }
                }

                fun pollSelector(selector: String) {
                    val escapedSelector = JSONObject.quote(selector)
                    val script = "(() => { try { return !!document.querySelector($escapedSelector); } catch (e) { return false; } })()"
                    webView.evaluateJavascript(script) { result ->
                        if (completed) return@evaluateJavascript
                        if (result == "true") {
                            takeSnapshot()
                        } else {
                            handler.postDelayed({
                                if (!completed) {
                                    pollSelector(selector)
                                }
                            }, 100)
                        }
                    }
                }

                webView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView?,
                        request: WebResourceRequest?
                    ): Boolean {
                        return !isAllowedHttpUri(request?.url)
                    }

                    override fun onPageFinished(view: WebView?, finishedUrl: String?) {
                        super.onPageFinished(view, finishedUrl)
                        if (completed || snapshotStarted) return
                        snapshotStarted = true

                        handler.postDelayed({
                            if (completed) return@postDelayed
                            if (!waitFor.isNullOrEmpty()) {
                                pollSelector(waitFor)
                            } else {
                                takeSnapshot()
                            }
                        }, 350)
                    }

                    override fun onReceivedError(
                        view: WebView?,
                        request: WebResourceRequest?,
                        error: WebResourceError?
                    ) {
                        super.onReceivedError(view, request, error)
                        if (request?.isForMainFrame == true && !completed) {
                            finishWithError("load DOM page: ${error?.description ?: "unknown error"}")
                        }
                    }
                }

                webView.loadUrl(url)
            } catch (e: Exception) {
                onDomResult(id, null, "start DOM navigation: ${e.message}")
            }
        }
    }
}
