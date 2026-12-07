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

    private fun isPrivateIpv4(bytes: ByteArray): Boolean {
        val a = bytes[0].toInt() and 0xff
        val b = bytes[1].toInt() and 0xff
        return a == 0 ||
            a == 10 ||
            (a == 100 && b in 64..127) ||
            a == 127 ||
            (a == 169 && b == 254) ||
            (a == 172 && b in 16..31) ||
            (a == 192 && b == 168) ||
            (a == 198 && (b == 18 || b == 19)) ||
            a >= 224
    }

    private fun isPrivateAddress(addr: InetAddress): Boolean {
        if (addr.isAnyLocalAddress ||
            addr.isLoopbackAddress ||
            addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress ||
            addr.isMulticastAddress
        ) {
            return true
        }
        val bytes = addr.address
        if (bytes.size == 4) {
            return isPrivateIpv4(bytes)
        }
        if (bytes.size == 16) {
            val b0 = bytes[0].toInt() and 0xff
            val b1 = bytes[1].toInt() and 0xff
            // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
            if ((b0 and 0xfe) == 0xfc || (b0 == 0xfe && (b1 and 0xc0) == 0x80) || b0 == 0xff) {
                return true
            }
            // ::ffff:0:0/96 (IPv4-mapped)
            val isV4Mapped = (0 until 10).all { bytes[it].toInt() == 0 } &&
                (bytes[10].toInt() and 0xff) == 0xff &&
                (bytes[11].toInt() and 0xff) == 0xff
            if (isV4Mapped) {
                return true
            }
            // 64:ff9b::/96 (NAT64)
            val isNat64 = b0 == 0x00 && b1 == 0x64 &&
                (bytes[2].toInt() and 0xff) == 0xff &&
                (bytes[3].toInt() and 0xff) == 0x9b &&
                (4 until 12).all { bytes[it].toInt() == 0 }
            if (isNat64) {
                return true
            }
        }
        return false
    }

    private fun isAllowedHttpUri(uri: Uri?): Boolean {
        val scheme = uri?.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host?.lowercase()?.trimEnd('.') ?: return false
        if (host.isEmpty() || host == "localhost" || host.endsWith(".localhost")) return false
        return try {
            val bare = host.removePrefix("[").removeSuffix("]")
            val addrPart = bare.substringBefore('%')
            // Only parse literal IP addresses synchronously on the UI thread;
            // hostname DNS is already validated by the Rust caller before dispatch.
            val isIpLiteral = addrPart.all { it.isDigit() || it == '.' } || addrPart.contains(':')
            if (!isIpLiteral) return true
            val addr = InetAddress.getByName(addrPart)
            !isPrivateAddress(addr)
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
