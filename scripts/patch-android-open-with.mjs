#!/usr/bin/env node
/**
 * Patch the Tauri-generated Android project for five things the template lacks:
 *
 * 1. "Open with" / "Always" for .md and local .html files. Android delivers
 *    these as ACTION_VIEW intents carrying a content:// or file:// URI — there
 *    is no command line on Android, so the desktop CLI-arg path never sees
 *    them. This patch adds intent-filters (markdown/text, plus a scheme-guarded
 *    content/file filter for text/html and application/xhtml+xml without
 *    CATEGORY_BROWSABLE so web links never route here) to the manifest and
 *    intent capture in MainActivity: the file is copied from the content
 *    resolver into the app's cache dir and a small incoming.json marker is
 *    written. The Rust command `get_incoming_file` hands that to the frontend
 *    which acknowledges the token after the note opens successfully.
 *
 * 2. System-bar insets. The template calls enableEdgeToEdge(), so the webview
 *    draws UNDER the status and navigation bars, and Android WebView reports
 *    env(safe-area-inset-*) = 0 — the app bar controls ended up cramped against
 *    the status bar. The patch applies the real status/cutout/nav insets as
 *    PADDING on the window's content view, so the webview viewport starts below
 *    the status bar and above the gesture bar on every Android version
 *    (including 15+/16 where edge-to-edge cannot be opted out of).
 *
 * 3. System back (gesture / button) that behaves like an app. The template's
 *    default finishes the activity outright, so back with Settings open killed
 *    the whole editor. Hide the IME first, then let window.__paperlingBack()
 *    close the topmost surface or start a guarded exit. On the app page
 *    only the one-use finishApp confirmation can finish the activity.
 *
 * 4. Launcher icon safe zone. `tauri icon` ships a foreground that fills the
 *    whole 108dp adaptive-icon canvas, so launcher masks can clip the logo's
 *    outer strokes. The patch bakes padding
 *    directly into the launcher bitmaps.
 *
 * 5. Backup rules. Private notes, WebView data and credentials are excluded
 *    from cloud backups. Device transfer can carry notes, never credentials
 *    or the map of local provider URIs.
 *
 * The PaperlingAndroid JS bridge and every evaluateJavascript call are
 * origin-guarded to the app's tauri.localhost origin: Android's JS interface
 * has no origin model of its own (unlike Tauri's IPC), and a remote page must
 * never hold a native bridge or have app JS evaluated over it.
 *
 * Idempotent via markers; fails loudly (dumping the target file) if the
 * template anchors moved — same contract as patch-android-release-signing.mjs.
 *
 * Usage: node patch-android-open-with.mjs <gen/android>
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MANIFEST_MARKER = "PAPERLING-OPEN-WITH";
const ACTIVITY_MARKER = "PAPERLING-INIntent";

const INTENT_FILTER_XML = `\
            <!-- ${MANIFEST_MARKER}: appear in "Open with" for markdown and text files -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/markdown" />
                <data android:mimeType="text/x-markdown" />
                <data android:mimeType="text/plain" />
            </intent-filter>
            <!-- ANDR-05 (#319): appear in "Open with" for local HTML files only.
                 Explicitly constrained to content:// and file:// schemes and
                 omitting CATEGORY_BROWSABLE so Paperling never appears for
                 http:// or https:// browser links. -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:scheme="content" />
                <data android:scheme="file" />
                <data android:mimeType="text/html" />
                <data android:mimeType="application/xhtml+xml" />
            </intent-filter>
`;

const ACTIVITY_IMPORTS = `\
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import org.json.JSONObject
`;

const ACTIVITY_BODY = `\
  // ${ACTIVITY_MARKER}: system-bar insets, "open with" handling, the app-style
  // back handler and the system document picker (CI patch).
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applySystemBarInsets()
    setupBackHandler()
    attachDocumentBridge()
    if (savedInstanceState == null) handleOpenIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    handleOpenIntent(intent)
  }

  // Edge-to-edge is on (and forced on Android 15+), and the WebView reports
  // env(safe-area-inset-*) as 0 — so pad the window's content view with the
  // real status/cutout/nav insets. The webview viewport then starts below the
  // status bar and above the gesture bar; the web app needs no inset CSS.
  private fun applySystemBarInsets() {
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.statusBars()
          or WindowInsetsCompat.Type.displayCutout()
          or WindowInsetsCompat.Type.navigationBars()
      )
      // IME-01 (#252): consuming these insets hides them from the WebView.
      // Reserve the keyboard here too so its viewport actually shrinks; CSS
      // measures zero overlay inset on this path and never subtracts twice.
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
  }

  // ANDR-19. A delayed or missing WebView result cannot approve an exit.
  // Back dismisses the IME first. The editor owns all app close decisions,
  // including a clean exit through the one-use finishApp handshake.
  private fun setupBackHandler() {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (isDestroyed || isFinishing) return
        val decor = window.decorView
        val insets = ViewCompat.getRootWindowInsets(decor)
        if (insets != null && insets.isVisible(WindowInsetsCompat.Type.ime())) {
          WindowCompat.getInsetsController(window, decor).hide(WindowInsetsCompat.Type.ime())
          return
        }
        val web = findWebView(decor)
        val url = web?.url
        if (web == null || url.isNullOrBlank() || url == "about:blank") {
          moveTaskToBack(false)
          return
        }
        // Leave a foreign page without evaluating any app code there.
        if (!isAppOrigin(web)) {
          finish()
          return
        }
        // Check again inside the queued script in case navigation started.
        // The first app page may still be waiting for its bridge reload.
        val backScript = """
          (function() {
            try {
              var origin = window.location.origin;
              if (origin !== 'https://tauri.localhost' && origin !== 'http://tauri.localhost') return;
              if (typeof window.__paperlingConfirmFinish === 'function') return;
              // Let the UI dismiss sheets even if the file bridge detached.
              // Only an unhandled press asks to background this task.
              return typeof window.__paperlingBack !== 'function' || window.__paperlingBack(true) === false;
            } catch (_) { return false; }
          })()
        """.trimIndent()
        try {
          web.evaluateJavascript(backScript) { background ->
            if (background == "true" && isAppOrigin(web) && web === findWebView(window.decorView)) {
              moveTaskToBack(false)
            }
          }
        } catch (_: RuntimeException) {
          // A detached renderer never authorizes finishing the activity.
          if (!isDestroyed && !isFinishing) moveTaskToBack(false)
        }
      }
    })
  }

  // The Tauri webview is buried in the view hierarchy; walk it depth-first.
  private fun findWebView(v: View?): WebView? {
    if (v is WebView) return v
    if (v is android.view.ViewGroup) {
      for (i in 0 until v.childCount) {
        findWebView(v.getChildAt(i))?.let { return it }
      }
    }
    return null
  }

  // Blank is useful only while attaching the interface. Never deliver data
  // or run native requests for a page before the app origin has committed.
  private fun isAppOrigin(web: WebView?): Boolean {
    if (isDestroyed || isFinishing || web == null) return false
    val url = web.url ?: return false
    val uri = Uri.parse(url)
    return (uri.scheme == "https" || uri.scheme == "http") && uri.host == "tauri.localhost" &&
      uri.userInfo == null && uri.port == -1
  }

  // ==== Web <-> native bridge ====
  //
  // One JavascriptInterface ("PaperlingAndroid") handles opening documents,
  // saving copies to Downloads and synchronizing edits to provider files.
  // Imported notes have private cache mirrors so Rust can read them.
  //
  // addJavascriptInterface only reaches pages that load AFTER the call, and
  // Tauri creates the webview (and starts loading) asynchronously well after
  // onCreate — so the attach retries until the webview exists and then reloads
  // the still-initializing page once if the bridge isn't visible to it.
  // Never reload a page which can already accept a handoff.
  private var documentBridgeAttached = false
  private var documentBridgeGaveUp = false
  private var documentBridgeReloaded = false
  private var documentBridgeRetries = 0
  private val requestOpenDocument = 4201
  // Keep the live list scoped to this WebView's Activity. A new launch
  // in a still-running process must not inherit last session's open tabs.
  @Volatile private var openMirrors: Set<String> = emptySet()

  // ANDR-08: all provider work, including slow cloud reads and re-imports,
  // shares one bounded queue across Activity recreation. Never block the UI.
  private companion object {
    val uriMapLock = Any()
    val documents = java.util.concurrent.ThreadPoolExecutor(
      1, 1, 30L, java.util.concurrent.TimeUnit.SECONDS, java.util.concurrent.ArrayBlockingQueue<Runnable>(8)
    ).apply { allowCoreThreadTimeOut(true) }
    const val maxImportBytes = 50L * 1024L * 1024L
    const val writeWindowMs = 14_000L
  }

  // ANDR-15: provider exceptions can include a URI, account name, or
  // private document path. Only codes created here cross into JavaScript.
  private class DocumentFailure(val code: String, cause: Throwable? = null) : java.io.IOException(code, cause)

  private fun bridgeError(error: Exception): String = when (error) {
    is DocumentFailure -> error.code
    is SecurityException -> "source-unavailable"
    else -> "device-failed"
  }

  private fun enqueueDocument(
    failure: (Exception) -> Unit,
    task: () -> Unit
  ) {
    try {
      documents.execute {
        try { task() } catch (e: Exception) { runOnUiThread { failure(e) } }
      }
    } catch (e: java.util.concurrent.RejectedExecutionException) {
      failure(IllegalStateException("Document queue is full. Try again in a moment."))
    }
  }


  private fun attachDocumentBridge() {
    if (isDestroyed || isFinishing || documentBridgeAttached || documentBridgeGaveUp) return
    val web = findWebView(window.decorView)
    if (web == null) {
      documentBridgeRetries += 1
      if (documentBridgeRetries > 200) {
        documentBridgeGaveUp = true
        return
      }
      android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ attachDocumentBridge() }, 150)
      return
    }
    // addJavascriptInterface is NOT origin-aware (unlike Tauri's IPC): once
    // attached, ANY page this WebView loads can call it. Only ever attach over
    // the app's own origin, and give up permanently if foreign content is
    // showing — a remote page must never hold a native bridge. A null URL
    // means the first load hasn't committed yet; the retry loop handles it.
    val currentUrl = web.url
    if (currentUrl != null && currentUrl != "about:blank" && !isAppOrigin(web)) {
      documentBridgeGaveUp = true
      return
    }
    documentBridgeAttached = true
    web.addJavascriptInterface(object {
      @android.webkit.JavascriptInterface
      fun openDocument() {
        // Origin re-check at entry: a page that navigated away after attach
        // must not be able to drive native actions.
        // SAF-01 (#253/#254): JavascriptInterface runs on a bridge thread.
        // Reading WebView.url there throws before the action can run. Both
        // hierarchy lookup and origin validation belong on the UI thread.
        runOnUiThread {
          if (isAppOrigin(findWebView(window.decorView))) {
            try { launchDocumentPicker() } catch (e: Exception) {
              reportPickerError(e)
            }
          }
        }
      }

      @android.webkit.JavascriptInterface
      fun canSaveToDownloads(): Boolean = android.os.Build.VERSION.SDK_INT >= 29

      // ANDR-12: finish the Activity after a save/discard decision. An
      // iframe also sees JavascriptInterface. Require the app's main page
      // to acknowledge the exact pending request before closing anything.
      @android.webkit.JavascriptInterface
      fun finishApp(token: String) {
        if (token.length != 32 || token.any { it !in "0123456789abcdef" }) return
        runOnUiThread {
          val web = findWebView(window.decorView) ?: return@runOnUiThread
          if (!isAppOrigin(web)) return@runOnUiThread
          val js = "(window.location.origin === 'https://tauri.localhost' || window.location.origin === 'http://tauri.localhost') && " +
            "typeof window.__paperlingConfirmFinish === 'function' && " +
            "window.__paperlingConfirmFinish(" + JSONObject.quote(token) + ") === true"
          try {
            web.evaluateJavascript(js) { result ->
              if (result == "true" && isAppOrigin(web) && web === findWebView(window.decorView)) finish()
            }
          } catch (_: RuntimeException) {
            // A failed dispatch leaves the token to expire and the app to recover.
          }
        }
      }

      // ANDR-11: these names are only compared with paths we already own.
      // Never open a path or grant a permission based on this list.
      @android.webkit.JavascriptInterface
      fun updateOpenMirrors(paths: String) {
        runOnUiThread {
          if (isAppOrigin(findWebView(window.decorView))) {
            val values = runCatching { org.json.JSONArray(paths) }.getOrNull() ?: return@runOnUiThread
            val current = mutableSetOf<String>()
            for (i in 0 until values.length()) current.add(values.optString(i))
            openMirrors = current
          }
        }
      }

      @android.webkit.JavascriptInterface
      fun acknowledgeOpen(token: String, path: String) {
        if (token.isBlank() && path.isBlank()) return
        runOnUiThread {
          if (isAppOrigin(findWebView(window.decorView))) {
            // Both marker publication and acknowledgement run on the
            // same serial queue. A delayed ack never removes a new intent.
            enqueueDocument({ /* boot fallback is still available */ }) {
              val marker = File(cacheDir, "incoming.json")
              if (marker.isFile) {
                val pending = JSONObject(marker.readText())
                // Older builds wrote only a path and name. A path match
                // must never stand in for a newer delivery's token.
                val matches = if (pending.isNull("token")) {
                  token.isEmpty() && path.isNotBlank() && pending.optString("path") == path
                } else {
                  token.isNotBlank() && pending.optString("token") == token
                }
                if (matches) marker.delete()
              }
            }
          }
        }
      }

      @android.webkit.JavascriptInterface
      fun saveToDownloads(name: String, content: String, mime: String, requestId: String, mirror: Boolean) {
        val start = android.os.SystemClock.elapsedRealtime()
        runOnUiThread {
          if (isAppOrigin(findWebView(window.decorView))) {
            enqueueDocument({ reportSaveFailure(requestId, it) }) {
              performSaveToDownloads(name, content, mime, requestId, start, mirror)
            }
          }
        }
      }

      @android.webkit.JavascriptInterface
      fun syncToSource(cachePath: String, content: String, requestId: String, expected: String) {
        val start = android.os.SystemClock.elapsedRealtime()
        runOnUiThread {
          if (isAppOrigin(findWebView(window.decorView))) {
            enqueueDocument({ reportSyncFailure(requestId, it) }) {
              performSyncToSource(cachePath, content.toByteArray(Charsets.UTF_8), requestId, expected, start)
            }
          }
        }
      }

      // ENC-05: a document that isn't plain UTF-8 keeps its encoding and line
      // endings; the bytes come ready-made, as base64.
      @android.webkit.JavascriptInterface
      fun syncBytesToSource(cachePath: String, base64: String, requestId: String, expected: String) {
        val start = android.os.SystemClock.elapsedRealtime()
        runOnUiThread {
          if (isAppOrigin(findWebView(window.decorView))) {
            enqueueDocument({ reportSyncFailure(requestId, it) }) {
              val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
              performSyncToSource(cachePath, bytes, requestId, expected, start)
            }
          }
        }
      }
    }, "PaperlingAndroid")
    // Only pages loaded after addJavascriptInterface see it. If the app page
    // already started loading, one early reload puts the bridge in place.
    val url = web.url
    if (!documentBridgeReloaded && url != null && url != "about:blank") {
      documentBridgeReloaded = true
      web.evaluateJavascript("if(!window.PaperlingAndroid)location.reload()", null)
    }
  }

  // ANDR-14: progress can still read 100 on the page about to reload.
  // Keep messages in arrival order on the UI thread. Verify the bridge
  // and inline handlers in the very same JS evaluation as each delivery.
  // A missing callback result during navigation isn't an acknowledgement.
  private val pendingDeliveries = java.util.ArrayDeque<Pair<Long, String>>()

  private fun queueDelivery(js: String) {
    val idle = pendingDeliveries.isEmpty()
    pendingDeliveries.addLast(android.os.SystemClock.elapsedRealtime() to js)
    if (idle) deliverNext()
  }

  private fun deliverNext() {
    if (isDestroyed || isFinishing) return
    // Same 60-second window as the original retries. The latest import
    // also survives in incoming.json until the editor acknowledges it.
    val now = android.os.SystemClock.elapsedRealtime()
    while (pendingDeliveries.isNotEmpty() && now - pendingDeliveries.first().first > 60_000L) {
      pendingDeliveries.removeFirst()
    }
    val next = pendingDeliveries.peekFirst() ?: return
    fun retry() {
      android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ deliverNext() }, 300)
    }
    val web = findWebView(window.decorView)
    if (!documentBridgeAttached || web == null || !isAppOrigin(web)) return retry()
    val ready = "if(!window.PaperlingAndroid || typeof window.__paperlingOpenFile !== 'function' || !Array.isArray(window.__paperlingPendingErrors))return false;"
    web.evaluateJavascript("(function(){" + ready + next.second + ";return true;})()") { result ->
      if (result == "true") {
        pendingDeliveries.removeFirst()
        deliverNext()
      } else {
        retry()
      }
    }
  }

  private fun deliverToWebview(path: String, name: String, token: String) {
    if (isDestroyed || isFinishing) return
    queueDelivery("window.__paperlingOpenFile(" +
      JSONObject.quote(path) + ", " + JSONObject.quote(name) + ", " + JSONObject.quote(token) + ")")
  }

  private fun launchDocumentPicker() {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      addFlags(
        Intent.FLAG_GRANT_READ_URI_PERMISSION
          or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
          or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
      )
      // "*/*", unfiltered: .md files are registered with every MIME under the
      // sun (octet-stream, text/plain, vendor types) — filtering would hide
      // exactly the files the user is looking for.
      type = "*/*"
    }
    startActivityForResult(intent, requestOpenDocument)
  }

  private fun reportPickerError(error: Exception) {
    if (isDestroyed || isFinishing) return
    queueDelivery("window.dispatchEvent(new CustomEvent('paperling:device-file-error', {detail: {message: " +
      JSONObject.quote(bridgeError(error)) + "}}))")
  }

  // "Save to Downloads": write into the shared Downloads collection via
  // MediaStore (no storage permission needed for the app's own inserts on
  // API 29+), then mirror the bytes into the app cache so the note has a real
  // path the Rust file commands can read (reopen, recents, autosave).
  // mime carries the file's type so exported HTML (unlike notes) opens in a
  // browser; anything blank or odd falls back to text/markdown.
  private fun reportSaveFailure(requestId: String, error: Exception) {
    webviewEval("window.__paperlingOnSaveResult && window.__paperlingOnSaveResult(false, " +
      JSONObject.quote(bridgeError(error)) + ", null, " + JSONObject.quote(requestId) + ")")
  }

  private fun safeLeaf(value: String): String {
    val name = value.replace(Regex("[/\\\\\\\\:*?\\"<>|]"), "_").map { if (it.isISOControl()) '_' else it }.joinToString("").trim()
    if (name.isBlank() || name == "." || name == "..") throw IllegalArgumentException("Invalid document name")
    return name
  }

  private fun requireCurrent(start: Long) {
    if (android.os.SystemClock.elapsedRealtime() - start > writeWindowMs) throw DocumentFailure("write-timeout")
  }

  // ANDR-24. Android forbids app hard links, even inside private storage.
  // Open the destination once, exclusively, without following a stale path.
  // Keep the new file's identity for cleanup, never that of the input.
  private fun writeExclusive(destination: File, input: java.io.InputStream): Long = input.use { source ->
    val flags = android.system.OsConstants.O_WRONLY or android.system.OsConstants.O_CREAT or
      android.system.OsConstants.O_EXCL
    val fd = android.system.Os.open(destination.absolutePath, flags, 0x180) // 0600
    try {
      val inode = android.system.Os.fstat(fd).st_ino
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val count = source.read(buffer)
        if (count < 0) break
        var offset = 0
        while (offset < count) {
          val n = android.system.Os.write(fd, buffer, offset, count - offset)
          if (n <= 0) throw java.io.IOException("Incomplete private copy")
          offset += n
        }
      }
      android.system.Os.fsync(fd)
      inode
    } finally {
      android.system.Os.close(fd)
    }
  }

  // ANDR-23. Conflict copies and HTML exports both skip the cache. Check
  // the pending Downloads entry against the bytes we just wrote, even for
  // standalone files larger than the import limit enforced by digestOf.
  private fun verifyDownload(uri: Uri, expected: ByteArray) {
    val input = contentResolver.openInputStream(uri) ?: throw DocumentFailure("source-unverified")
    input.use { stream ->
      val buffer = ByteArray(64 * 1024)
      var offset = 0
      while (offset < expected.size) {
        val count = stream.read(buffer, 0, minOf(buffer.size, expected.size - offset))
        if (count <= 0) throw DocumentFailure("source-unverified")
        for (i in 0 until count) {
          if (buffer[i] != expected[offset + i]) throw DocumentFailure("source-unverified")
        }
        offset += count
      }
      if (stream.read() != -1) throw DocumentFailure("source-unverified")
    }
  }

  private fun performSaveToDownloads(
    rawName: String, content: String, rawMime: String, requestId: String, start: Long, mirror: Boolean
  ) {
      if (android.os.Build.VERSION.SDK_INT < 29) throw IllegalStateException("Needs Android 10+")
      val safe = safeLeaf(rawName)
      val bytes = content.toByteArray(Charsets.UTF_8)
      if (mirror && bytes.size > maxImportBytes) throw DocumentFailure("file-too-large")
      requireCurrent(start)
      val mime = rawMime.trim().replace(Regex("[^A-Za-z0-9+./-]"), "").ifBlank { "text/markdown" }
      val values = android.content.ContentValues().apply {
        put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, safe)
        put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mime)
        put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS)
        put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val uri = contentResolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw IllegalStateException("Could not create the Downloads entry")
      var cache: Pair<File, Long>? = null
      var publicationStarted = false
      val actualName: String
      try {
        contentResolver.openOutputStream(uri)?.use { out ->
          out.write(bytes)
          out.flush()
        } ?: throw IllegalStateException("Could not open the Downloads entry for writing")
        verifyDownload(uri, bytes)
        actualName = safeLeaf(queryDisplayName(uri) ?: safe)
        // Exports are standalone. Don't retain a second copy and a write
        // grant for every exported HTML file or evict live note mappings.
        if (mirror) {
          val dir = workingDirFor(uri)
          val destination = File(dir, actualName)
          val inode = writeExclusive(destination, bytes.inputStream())
          cache = destination to inode
        }
        val done = android.content.ContentValues().apply {
          put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0)
        }
        requireCurrent(start)
        publicationStarted = true
        if (contentResolver.update(uri, done, null, null) != 1) throw java.io.IOException("Could not publish download")
        // Publishing can fail or time out. Never evict an older grant
        // until this Downloads entry has actually become available.
        cache?.let { rememberSourceUri(it.first, uri, true) }
      } catch (t: Throwable) {
        cache?.let { (file, inode) -> discardVerifiedRecovery(file, digestOf(bytes.inputStream()), inode) }
        // A provider may publish before its reply fails. Once publication
        // starts the file can belong to a user or another editor.
        if (publicationStarted) throw DocumentFailure("source-unverified", t)
        try { contentResolver.delete(uri, null, null) } catch (_: Exception) {}
        throw t
      }
      val js = "window.__paperlingOnSaveResult && window.__paperlingOnSaveResult(true, " +
        (cache?.first?.absolutePath?.let { JSONObject.quote(it) } ?: "null") + ", " +
        JSONObject.quote(actualName) + ", " + JSONObject.quote(requestId) + ")"
      runOnUiThread { webviewEval(js) }
  }

  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != requestOpenDocument) return
    val uri = if (resultCode == RESULT_OK) data?.data else null
    if (uri == null) {
      // Cancelled. The JS open action has no pending promise to resolve.
      return
    }
    enqueueDocument(::reportPickerError) {
      val grantFlags = (data?.flags ?: 0) and
        (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
      takePersistableGrant(uri, grantFlags)
      val writable = isDocumentWritable(uri, (grantFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0)
      val name = resolveImportedName(uri, data?.type, "picked.md", "picked.html")
      val safe = safeLeaf(name)
      val outFile = importToCache(uri, safe)
      rememberSourceUri(outFile, uri, writable)
      handoffImported(outFile)
    }
  }

  // The JS-injection point for save and sync callbacks. Foreign pages
  // get nothing evaluated over them (see isAppOrigin).
  private fun webviewEval(js: String) {
    if (isDestroyed || isFinishing) return
    val web = findWebView(window.decorView) ?: return
    if (!isAppOrigin(web)) return
    web.evaluateJavascript(js, null)
  }

  // A file manager "Open with Paperling" hands us a content:// URI the Rust
  // file commands cannot read. Copy it into the app-private cache, then
  // deliver it to the web app twice over, on purpose:
  //   - incoming.json as the boot-time fallback until the editor acknowledges it
  //   - the JS bridge (__paperlingOpenFile) as the live path, which also
  //     covers warm starts where the boot pull already ran.
  // The app dedupes the two deliveries by tab path.
  private fun handleOpenIntent(intent: Intent?) {
    if (intent?.action != Intent.ACTION_VIEW) return
    val uri = intent.data ?: return
    // ANDR-05 (#319): defense-in-depth scheme guard alongside the manifest's
    // content/file intent-filter so web links can never enter the import path.
    if (uri.scheme != "content" && uri.scheme != "file") return
    enqueueDocument(::reportPickerError) {
      if (uri.scheme == "file") {
        val path = File(uri.path ?: throw java.io.IOException("Missing path")).canonicalFile
        if (!path.isFile || path.path.startsWith(File(applicationInfo.dataDir).canonicalPath + File.separator)) {
          throw SecurityException("Cannot import this file")
        }
      }
      val grantFlags = intent.flags and
        (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
      if ((intent.flags and Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION) != 0) {
        takePersistableGrant(uri, grantFlags)
      }
      val writable = isDocumentWritable(uri, (grantFlags and Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0)
      val name = resolveImportedName(uri, intent.type, "opened.md", "opened.html")
      val safe = safeLeaf(name)
      val outFile = importToCache(uri, safe)
      rememberSourceUri(outFile, uri, writable)
      handoffImported(outFile)
    }
  }

  // Both the picker and Open With can finish after an Activity is gone.
  // Preserve the latest import for boot. If marker storage is unavailable
  // still deliver the live handoff without acknowledging any older marker.
  private fun handoffImported(outFile: File) {
    val token = try {
      val id = java.util.UUID.randomUUID().toString()
      val payload = JSONObject()
        .put("path", outFile.absolutePath)
        .put("name", outFile.name)
        .put("token", id)
      val temporary = File.createTempFile("incoming", ".part", cacheDir)
      try {
        writeSyncedJson(temporary, payload)
        if (temporary.renameTo(File(cacheDir, "incoming.json"))) id else ""
      } finally {
        temporary.delete()
      }
    } catch (_: Exception) { "" }
    runOnUiThread { deliverToWebview(outFile.absolutePath, outFile.name, token) }
  }

  // ANDR-02 (#305): imported SAF / Open-With / Downloads notes edit a working
  // copy in cache/open/<hash>/<name>. Keep each cache path paired with its
  // source content:// URI so Save and Autosave write back to the real device
  // file instead of only updating the disposable cache mirror.
  private val maxTrackedUris = 200

  private fun canonicalPathOf(file: File): String {
    return try { file.canonicalPath } catch (_: Exception) { file.absolutePath }
  }

  private fun externalUrisFile(): File = File(filesDir, "external-uris.json")

  // ANDR-10: process death can leave temp files behind. Keep URI grants,
  // recovery staging and the Rust key writer's temp files in one directory
  // excluded from both cloud backup and device transfer.
  private fun privateStaging(): File {
    val dir = File(applicationInfo.dataDir, "paperling-private-tmp")
    if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) throw DocumentFailure("source-unavailable")
    return dir
  }

  private fun readExternalUriMap(): JSONObject {
    val file = externalUrisFile()
    if (!file.exists()) return JSONObject()
    // ANDR-13: a provider link can be the only way back to a document.
    // Never replace an unreadable file with an empty map. Preserve invalid
    // JSON in the backup-excluded directory and report this operation as
    // failed, without exposing the contents of a parser exception.
    val text = file.readText(Charsets.UTF_8)
    val map = try {
      val parser = org.json.JSONTokener(text)
      val parsed = parser.nextValue() as? JSONObject ?: throw org.json.JSONException("Invalid map")
      if (parser.nextClean().code != 0) throw org.json.JSONException("Trailing data")
      parsed
    } catch (_: org.json.JSONException) {
      val preserved = File(privateStaging(), "external-uris-damaged-" + java.util.UUID.randomUUID() + ".json")
      if (!file.renameTo(preserved)) throw java.io.IOException("Could not read saved file locations. Use Save As to keep edits.")
      throw java.io.IOException("Saved file locations were damaged. Use Save As to keep edits and reopen originals from the device.")
    }
    // ANDR-16: a single bad entry must not revoke the other documents'
    // grants. Don't remove keys through a live JSONObject iterator.
    val damaged = mutableListOf<String>()
    val keys = map.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      val entry = map.optJSONObject(key)
      val raw = entry?.opt("uri") as? String
      val uri = if (raw.isNullOrBlank()) null else Uri.parse(raw)
      val valid = uri != null && when (uri.scheme) {
        "content" -> !uri.authority.isNullOrBlank()
        "file" -> uri.path?.startsWith("/") == true
        else -> false
      }
      if (key.isBlank() || !valid || entry?.opt("writable") !is Boolean) damaged.add(key)
    }
    if (damaged.isNotEmpty()) {
      // Keep the exact original in the backup-excluded directory before
      // publishing a replacement. A failed copy leaves the active map intact.
      val staging = privateStaging()
      val preserved = File(staging, "external-uris-damaged-" + java.util.UUID.randomUUID() + ".json")
      writeExclusive(preserved, file.inputStream())
      syncDirectory(staging)
      for (key in damaged) map.remove(key)
      // An empty repaired map is valid for a new import or Downloads
      // save. lookupSourceUri still rejects every missing old link.
      writeExternalUriMap(map)
    }
    return map
  }

  private fun syncDirectory(directory: File) {
    val dir = android.system.Os.open(directory.absolutePath, android.system.OsConstants.O_RDONLY, 0)
    try { android.system.Os.fsync(dir) } finally { android.system.Os.close(dir) }
  }

  private fun writeSyncedJson(file: File, data: JSONObject) {
    file.outputStream().use { out ->
      out.write(data.toString().toByteArray(Charsets.UTF_8))
      out.fd.sync()
    }
  }

  // Android may use two different names for the app data root. The
  // frontend knows the raw paths and the grant map uses canonical ones.
  // Resolve only our own cache root, off the UI thread. Never resolve a
  // caller-supplied path or open a file based on this list.
  private fun protectedMirrors(): Set<String> {
    val live = openMirrors
    val paths = live.toMutableSet()
    val root = File(cacheDir, "open")
    val canonical = root.canonicalPath
    for (path in live) {
      val file = File(path)
      val dir = file.parentFile ?: continue
      if (dir.parentFile?.name != "open" || dir.parentFile?.parentFile?.name != "cache") continue
      val suffix = File.separator + dir.name + File.separator + file.name
      paths.add(root.absolutePath + suffix)
      paths.add(canonical + suffix)
    }
    return paths
  }

  private fun rememberSourceUri(cacheFile: File, uri: Uri, writable: Boolean) {
    synchronized(uriMapLock) {
        val map = readExternalUriMap()
        val entry = JSONObject()
        entry.put("uri", uri.toString())
        entry.put("writable", writable)
        entry.put("at", System.currentTimeMillis())
        val newKey = canonicalPathOf(cacheFile)
        map.put(newKey, entry)
        if (map.length() > maxTrackedUris) {
          val live = protectedMirrors()
          val entries = mutableListOf<Pair<String, Long>>()
          val keys = map.keys()
          while (keys.hasNext()) {
            val k = keys.next()
            if (k == newKey || k in live) continue
            val at = map.optJSONObject(k)?.optLong("at", 0L) ?: 0L
            entries.add(k to at)
          }
          entries.sortBy { it.second }
          val excess = map.length() - maxTrackedUris
          if (entries.size < excess) throw java.io.IOException("Too many open documents")
          for (i in 0 until excess) {
            map.remove(entries[i].first)
          }
        }
        writeExternalUriMap(map)
    }
  }

  private fun writeExternalUriMap(map: JSONObject) {
    filesDir.mkdirs()
    val dest = externalUrisFile()
    val tmp = File.createTempFile("external-uris", ".tmp", privateStaging())
    try {
      writeSyncedJson(tmp, map)
      if (!tmp.renameTo(dest)) throw java.io.IOException("Could not remember the original file")
    } finally {
      tmp.delete()
    }
  }

  private fun lookupSourceUri(cacheFile: File): Pair<Uri, Boolean>? {
    synchronized(uriMapLock) {
      val map = readExternalUriMap()
      val entry = map.optJSONObject(canonicalPathOf(cacheFile)) ?: return null
      val uriText = entry.optString("uri", "")
      if (uriText.isEmpty()) return null
      return Uri.parse(uriText) to entry.optBoolean("writable", false)
    }
  }

  private fun takePersistableGrant(uri: Uri, flags: Int) {
    val rw = flags and (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    if (rw == 0) return
    try {
      contentResolver.takePersistableUriPermission(uri, rw)
    } catch (_: Exception) {
      if ((rw and Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0 && rw != Intent.FLAG_GRANT_READ_URI_PERMISSION) {
        try {
          contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: Exception) {}
      }
    }
  }

  private fun isDocumentWritable(uri: Uri, fallback: Boolean): Boolean {
    val granted = fallback || checkUriPermission(uri, android.os.Process.myPid(), android.os.Process.myUid(),
      Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == android.content.pm.PackageManager.PERMISSION_GRANTED
    if (!granted) return false
    if (DocumentsContract.isDocumentUri(this, uri)) {
      try {
        contentResolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_FLAGS), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_FLAGS)
            if (idx >= 0 && !cursor.isNull(idx)) {
              return (cursor.getInt(idx) and DocumentsContract.Document.FLAG_SUPPORTS_WRITE) != 0
            }
          }
        }
      } catch (_: Exception) {
        // Fall through to intent-grant fallback.
      }
    }
    return true
  }

  private fun openTruncatedOutputStream(uri: Uri): java.io.OutputStream? {
    return try {
      contentResolver.openOutputStream(uri, "wt")
    } catch (_: IllegalArgumentException) {
      contentResolver.openOutputStream(uri, "rwt")
    } catch (_: UnsupportedOperationException) {
      contentResolver.openOutputStream(uri, "rwt")
    }
  }

  private fun reportSyncFailure(requestId: String, error: Exception) {
    webviewEval("(function(error,id){" +
      "if(window.__paperlingOnSyncResult && window.__paperlingOnSyncResult(false,error,id))return;" +
      "if(window.__paperlingOnLateSyncFailure)window.__paperlingOnLateSyncFailure(error)" +
      "})(" +
      JSONObject.quote(bridgeError(error)) + ", " +
      JSONObject.quote(requestId) + ")")
  }

  // Always hash the raw provider bytes. The cache mtime tells us nothing about
  // edits made through another app or another device. Compare with the exact
  // revision the tab opened, including any original BOM and line endings.
  private fun digestOf(input: java.io.InputStream, copy: java.io.OutputStream? = null): String {
    val digest = java.security.MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    input.use {
      while (true) {
        val count = it.read(buffer)
        if (count < 0) break
        total += count
        if (total > maxImportBytes) throw DocumentFailure("file-too-large")
        copy?.write(buffer, 0, count)
        digest.update(buffer, 0, count)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  private fun sourceRevision(uri: Uri): String = digestOf(
    contentResolver.openInputStream(uri) ?: throw DocumentFailure("source-unavailable")
  )

  // ANDR-09: never open a truncating provider stream until verified,
  // durable bytes exist outside the evictable cache.
  private fun stageOriginal(target: File, expected: String, provider: Uri? = null): File {
    val staged = File.createTempFile("original-", ".part", privateStaging())
    try {
      staged.outputStream().use { out ->
        val original = if (provider == null) target.inputStream() else
          contentResolver.openInputStream(provider) ?: throw DocumentFailure("source-unavailable")
        if (digestOf(original, out) != expected) throw DocumentFailure("source-changed")
        out.fd.sync()
      }
      if (digestOf(staged.inputStream()) != expected) throw DocumentFailure("source-unavailable")
      return staged
    } catch (error: Exception) {
      staged.delete()
      throw error
    }
  }

  private fun publishRecovery(staged: File, target: File, expected: String): Pair<File, Long> {
    val notes = File(applicationInfo.dataDir, "notes")
    notes.mkdirs()
    val ext = target.extension.lowercase().takeIf {
      it in setOf("md", "markdown", "mdown", "mdx", "mkd", "txt", "text", "html", "htm")
    } ?: "md"
    val copy = File(notes, "Recovered-" + java.util.UUID.randomUUID() + "." + ext)
    val inode = writeExclusive(copy, staged.inputStream())
    // Flush the directory entry as well as the file, so a crash after the
    // provider truncates still leaves an ordinary, visible note.
    try {
      if (digestOf(copy.inputStream()) != expected || android.system.Os.lstat(copy.absolutePath).st_ino != inode) {
        throw DocumentFailure("source-unverified")
      }
      syncDirectory(notes)
      return copy to inode
    } catch (error: Exception) {
      // Only after an exclusive create, and only if still our exact file.
      // The provider has not been opened for writing yet.
      discardVerifiedRecovery(copy, expected, inode)
      throw error
    }
  }

  private fun discardVerifiedRecovery(copy: File, expected: String, inode: Long) {
    // A user may have edited, moved or deleted this note during a cloud
    // write. If it changed or cannot be checked, leave it alone.
    try {
      if (digestOf(copy.inputStream()) == expected && android.system.Os.lstat(copy.absolutePath).st_ino == inode) {
        copy.delete()
      }
    } catch (_: Exception) {}
  }

  private fun performSyncToSource(
    cachePath: String, content: ByteArray, requestId: String, revisions: String, start: Long
  ) {
    // ANDR-18: ordinarily the cache and provider revisions agree. If the
    // provider acknowledged a previous write but our mirror failed, a
    // manual retry must check both and preserve the *provider* bytes.
    val cacheRevision = revisions.substringBefore(':')
    val expected = revisions.substringAfter(':')
    val rootPrefix = File(cacheDir, "open").canonicalPath + File.separator
    val target = File(cachePath).canonicalFile
    if (!target.path.startsWith(rootPrefix) || !target.isFile || expected.isEmpty()) {
      throw DocumentFailure("source-unavailable")
    }
    val (sourceUri, writable) = lookupSourceUri(target) ?: throw DocumentFailure("source-unavailable")
    if (!writable) throw DocumentFailure("source-read-only")
    requireCurrent(start)
    val next = digestOf(content.inputStream())
    val staged = if (expected == cacheRevision) {
      stageOriginal(target, expected)
    } else {
      if (digestOf(target.inputStream()) != cacheRevision) throw DocumentFailure("source-changed")
      // A timed-out write may have completed after JS stopped waiting.
      // Repair the mirror without opening the provider for writing again.
      if (sourceRevision(sourceUri) == next) {
        reportVerifiedSync(requestId, next)
        return
      }
      stageOriginal(target, expected, sourceUri)
    }
    try {
      // Check the provider after staging, immediately before the write.
      // A previous reply may have timed out after a successful write.
      val actual = sourceRevision(sourceUri)
      if (actual != next) {
        if (actual != expected) throw DocumentFailure("source-changed")
        requireCurrent(start)
        val (copy, inode) = publishRecovery(staged, target, expected)
        try {
          // Publishing recovery may stall. Check the provider again at
          // the last practical moment before requesting a truncating open.
          staged.delete()
          if (sourceRevision(sourceUri) != expected) throw DocumentFailure("source-changed")
          requireCurrent(start)
        } catch (error: Exception) {
          discardVerifiedRecovery(copy, expected, inode)
          throw error
        }
        try {
          val stream = openTruncatedOutputStream(sourceUri)
            ?: throw DocumentFailure("source-unavailable")
          stream.use { out ->
            out.write(content)
            out.flush()
          }
          if (sourceRevision(sourceUri) != next) throw DocumentFailure("source-unverified")
        } catch (error: Exception) {
          // ANDR-17: even the exact OLD bytes may only be a stale read
          // while a remote truncation or delayed write is still pending.
          // Keep the recovery unless the requested NEW bytes are verified.
          val after = try { sourceRevision(sourceUri) } catch (_: Exception) { null }
          if (after != next) throw DocumentFailure("source-recovered:" + copy.name, error)
        }
        discardVerifiedRecovery(copy, expected, inode)
      }
    } finally {
      staged.delete()
    }
    reportVerifiedSync(requestId, next)
  }

  private fun reportVerifiedSync(requestId: String, next: String) {
    val js = "window.__paperlingOnSyncResult && window.__paperlingOnSyncResult(true, null, " +
      JSONObject.quote(requestId) + ", " + JSONObject.quote(next) + ")"
    runOnUiThread { webviewEval(js) }
  }

  // ANDR-01: every source document gets its own working directory,
  // keyed by its URI. Before this, all imports lived in one flat folder named
  // by display name, so opening folderA/report.md and then folderB/report.md
  // overwrote the first note's working copy while its tab stayed open. The
  // same source still maps to the same path, which the app relies on to
  // dedupe the boot-time and live deliveries of one file.
  private fun workingDirFor(uri: Uri): File {
    val digest = java.security.MessageDigest.getInstance("SHA-256")
      .digest(uri.toString().toByteArray(Charsets.UTF_8))
    val key = digest.take(8).joinToString("") { "%02x".format(it) }
    val dir = File(File(cacheDir, "open"), key)
    dir.mkdirs()
    return dir
  }

  private fun isOpenMirror(file: File): Boolean {
    // Use the same cache-root aliases as eviction, including on the
    // second check after a provider read.
    val live = protectedMirrors()
    return file.absolutePath in live || canonicalPathOf(file) in live
  }

  // ANDR-11: a provider can rename a document without changing its URI.
  // Preserve the live path (or the most recent compatible mirror) instead
  // of opening two independent buffers for the same provider document.
  private fun priorMirror(uri: Uri, dir: File, safe: String): File? {
    val map = readExternalUriMap()
    val keys = map.keys()
    val parent = canonicalPathOf(dir)
    val html = setOf("html", "htm")
    val wantHtml = File(safe).extension.lowercase() in html
    var best: File? = null
    var latest = Long.MIN_VALUE
    while (keys.hasNext()) {
      val key = keys.next()
      val entry = map.optJSONObject(key) ?: continue
      if (entry.optString("uri") != uri.toString() || File(key).parent != parent) continue
      val file = File(dir, File(key).name)
      if (isOpenMirror(file)) return file
      // A closed mirror must still route to the right renderer.
      val at = entry.optLong("at", 0L)
      if (at > latest && (file.extension.lowercase() in html) == wantHtml && file.isFile) {
        best = file
        latest = at
      }
    }
    return best
  }

  // Copy through a sibling temp file, bounded by the Rust read_file limit.
  // Re-check after a slow provider read in case the tab opened meanwhile.
  private fun importToCache(uri: Uri, safe: String): File {
    val dir = workingDirFor(uri)
    val outFile = priorMirror(uri, dir, safe) ?: File(dir, safe)
    if (outFile.isFile && isOpenMirror(outFile)) return outFile
    val tmp = File.createTempFile("import", ".part", dir)
    try {
      val incoming = tmp.outputStream().use { dst ->
        val src = contentResolver.openInputStream(uri) ?: throw java.io.IOException("Could not open the document")
        digestOf(src, dst)
      }
      if (outFile.isFile && outFile.length() == tmp.length() && digestOf(outFile.inputStream()) == incoming) {
        return outFile
      }
      if (outFile.isFile && isOpenMirror(outFile)) return outFile
      if (!tmp.renameTo(outFile)) throw java.io.IOException("Could not store the imported file")
      return outFile
    } finally {
      tmp.delete()
    }
  }

  // ANDR-05 (#319): MIME-aware fallback filename and .html extension repair.
  // File managers and MediaStore providers sometimes supply a blank display
  // name or a bare numeric ID (e.g. "12345") for local HTML files; ensuring
  // the cached copy ends in .html/.htm lets the frontend route it into the
  // sanitized HTML reader instead of opening raw markup as markdown.
  private fun resolveImportedName(
    uri: Uri,
    intentType: String?,
    defaultMdName: String,
    defaultHtmlName: String,
  ): String {
    val providerType = try { contentResolver.getType(uri) } catch (_: Exception) { null }
    val mime = (intentType?.takeIf { it.isNotBlank() && it != "*/*" } ?: providerType)
      ?.substringBefore(';')
      ?.trim()
      ?.lowercase()
    val isHtml = mime == "text/html" || mime == "application/xhtml+xml"
    val display = queryDisplayName(uri) ?: return if (isHtml) defaultHtmlName else defaultMdName
    if (isHtml && !display.lowercase().endsWith(".html") && !display.lowercase().endsWith(".htm")) {
      return "$display.html"
    }
    return display
  }

  private fun queryDisplayName(uri: Uri): String? {
    if (uri.scheme == "file") {
      val path = uri.path ?: return null
      return File(path).name.takeIf { it.isNotBlank() }
    }
    try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (idx >= 0) {
            cursor.getString(idx)?.takeIf { it.isNotBlank() }?.let { return it }
          }
        }
      }
    } catch (e: Exception) {
      // Fall through to the last path segment.
    }
    return uri.lastPathSegment?.takeIf { it.isNotBlank() }
  }
}
`;

const fail = (msg, content, path) => {
    console.error(`::error::${msg}`);
    console.error(`----- ${path} -----`);
    console.error(content);
    process.exit(1);
};

const genDir = process.argv[2];
if (!genDir) {
    console.error("Usage: node patch-android-open-with.mjs <gen/android>");
    process.exit(1);
}

// Validate every template before writing any output. Keep the generator's
// line endings, including when the patch runs on Windows.
const mainDir = join(genDir, "app", "src", "main");
const lf = (source) => source.replace(/\r\n/g, "\n");
const originalEndings = (source, original) => original.includes("\r\n") ? lf(source).replace(/\n/g, "\r\n") : source;
function readTemplate(path) {
    try { return readFileSync(path, "utf8"); }
    catch (error) { fail(`Cannot read ${path}: ${error.message}`, "", path); }
}

// ---- 1. AndroidManifest.xml: VIEW intent-filter ----
const manifestPath = join(mainDir, "AndroidManifest.xml");
const rawManifest = readTemplate(manifestPath);
let manifest = lf(rawManifest);
// Keep indices intact when a template comment contains an example activity.
const maskComments = (xml) => xml.replace(/<!--[\s\S]*?-->/g, (comment) => " ".repeat(comment.length));
const xml = maskComments(manifest);
const targets = [...xml.matchAll(/<activity(?=[\s>])[^>]*>/g)].filter(([tag]) =>
    /\sandroid:name\s*=\s*(["'])(?:(?:[\w.$]*|\$\{applicationId\})\.)?MainActivity\1/.test(tag));
if (targets.length !== 1 || targets[0][0].endsWith("/>")) {
    fail("Expected one MainActivity with a body in AndroidManifest.xml.", manifest, manifestPath);
}
const contentStart = targets[0].index + targets[0][0].length;
const contentEnd = xml.indexOf("</activity>", contentStart);
const body = manifest.slice(contentStart, contentEnd);
const activeBody = xml.slice(contentStart, contentEnd);
if (contentEnd < 0 || /<activity(?=[\s>])/.test(activeBody)) {
    fail("Missing MainActivity closing tag in AndroidManifest.xml.", manifest, manifestPath);
}
const views = activeBody.match(/android\.intent\.action\.VIEW/g) ?? [];
if (manifest.includes(MANIFEST_MARKER)) {
    // The original marker predates HTML handling. A stale or misplaced
    // marker must not silently disable the new filters or widen routing.
    if (manifest.split(MANIFEST_MARKER).length !== 2 || !body.includes(INTENT_FILTER_XML.trim()) ||
        views.length !== 2 || !activeBody.includes(maskComments(INTENT_FILTER_XML).trim())) {
        fail("Outdated Android manifest patch. Regenerate the Android project.", "", manifestPath);
    }
} else {
    if (views.length) fail("Unexpected VIEW filter on MainActivity.", body, manifestPath);
    const indentation = manifest.slice(0, contentEnd).match(/[ \t]*$/)[0];
    manifest = manifest.slice(0, contentEnd).trimEnd() + "\n" + INTENT_FILTER_XML + indentation + manifest.slice(contentEnd);
}

// ---- 1b. Keep secrets and private notes out of cloud backups. ANDR-07. ----
// Android 12+ uses dataExtractionRules, earlier releases use fullBackupContent.
// The Tauri data directory is root. The provider map is instead in filesDir.
const apps = [...xml.matchAll(/<application(?=[\s>])[^>]*>/g)];
if (apps.length !== 1 || apps[0].index > targets[0].index || apps[0][0].endsWith("/>")) {
    fail("Expected an application containing MainActivity.", manifest, manifestPath);
}
const appTag = apps[0][0];
let backupAttrs = "";
for (const [name, value] of [
    ["fullBackupContent", "@xml/paperling_backup_rules"],
    ["dataExtractionRules", "@xml/paperling_data_extraction_rules"],
]) {
    const attributes = [...appTag.matchAll(/\sandroid:(fullBackupContent|dataExtractionRules)\s*=\s*(["'])([^"']*)\2/g)]
        .filter((match) => match[1] === name);
    if (attributes.length > 1 || (attributes.length && attributes[0][3] !== value)) {
        fail(`Conflicting android:${name} in AndroidManifest.xml.`, appTag, manifestPath);
    }
    if (!attributes.length) backupAttrs += `\n    android:${name}="${value}"`;
}
const attrAt = apps[0].index + appTag.length - 1;
manifest = manifest.slice(0, attrAt) + backupAttrs + manifest.slice(attrAt);
const BACKUP_RULES_XML = `\
<?xml version="1.0" encoding="utf-8"?>
<!-- PAPERLING-BACKUP-RULES: keep the AI key and the private notes out of
     cloud/device backups — the key must never leave the app sandbox, and
     the notes are local-first by design. -->
<full-backup-content>
    <exclude domain="root" path="ai-key" />
    <exclude domain="root" path="paperling-private-tmp/" />
    <exclude domain="root" path="notes/" />
    <exclude domain="root" path="app_webview/" />
    <exclude domain="file" path="external-uris.json" />
</full-backup-content>
`;
const EXTRACTION_RULES_XML = `\
<?xml version="1.0" encoding="utf-8"?>
<!-- PAPERLING-BACKUP-RULES: Android 12+ counterpart of
     paperling_backup_rules.xml (cloud backups and device-to-device
     migration). -->
<data-extraction-rules>
    <cloud-backup>
        <exclude domain="root" path="ai-key" />
        <exclude domain="root" path="paperling-private-tmp/" />
        <exclude domain="root" path="notes/" />
        <exclude domain="root" path="app_webview/" />
        <exclude domain="file" path="external-uris.json" />
    </cloud-backup>
    <device-transfer>
        <exclude domain="root" path="ai-key" />
        <exclude domain="root" path="paperling-private-tmp/" />
        <exclude domain="file" path="external-uris.json" />
    </device-transfer>
</data-extraction-rules>
`;

// ---- 2. MainActivity.kt: insets + intent capture ----
const activityPath = join(mainDir, "java");
let activityFile;
try {
    // The package dir mirrors the app identifier.
    const walk = (dir) =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
            const p = join(dir, e.name);
            return e.isDirectory() ? walk(p) : e.name === "MainActivity.kt" ? [p] : [];
        });
    const found = walk(activityPath);
    if (found.length !== 1) fail(`Expected exactly one MainActivity.kt under ${activityPath}, found ${found.length}.`, "", activityPath);
    activityFile = found[0];
} catch (err) {
    console.error(`::error::Cannot locate MainActivity.kt: ${err.message}`);
    process.exit(1);
}

const rawActivity = readTemplate(activityFile);
let activity = lf(rawActivity);
const imports = activity.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("import "));
const required = ["import android.os.Bundle", ...ACTIVITY_IMPORTS.trim().split("\n")];
const missing = required.filter((line) => !imports.includes(line));
if (required.some((line) => imports.filter((item) => item === line).length > 1)) {
    fail("Duplicate import in MainActivity.kt.", activity, activityFile);
}
const classHeader = /^[ \t]*class\s+MainActivity\s*:\s*TauriActivity\s*\(\s*\)\s*\{[ \t]*$/m.exec(activity);
if (!classHeader) fail("Expected class MainActivity extending TauriActivity.", activity, activityFile);
const classStart = classHeader.index + classHeader[0].length;
if (activity.includes(ACTIVITY_MARKER)) {
    if (missing.length || activity.slice(classStart).trim() !== ACTIVITY_BODY.trim()) {
        fail("Outdated Android activity patch. Regenerate a clean Android project with tauri android init and run this patch again.", "", activityFile);
    }
} else {
    if (!/^import android\.os\.Bundle[ \t]*$/m.test(activity)) {
        fail("Missing Bundle import in MainActivity.kt.", activity, activityFile);
    }
    // Never replace unrelated methods when a new template adds another
    // lifecycle hook. Some versions omit enableEdgeToEdge and its import.
    const template = activity.slice(classStart).replace(/\s+/g, "");
    if (!/^overridefunonCreate\(savedInstanceState:Bundle\?\)\{(?:enableEdgeToEdge\(\);?)?super\.onCreate\(savedInstanceState\);?\}\}$/.test(template)) {
        fail("Unrecognized MainActivity body. Review the updated Android template.", activity, activityFile);
    }
    activity = activity.slice(0, classStart) + "\n" + ACTIVITY_BODY;
    if (missing.length) {
        activity = activity.replace(/^import android\.os\.Bundle[ \t]*$/m, (line) => line + "\n" + missing.join("\n"));
    }
}

// ---- 3. Launcher icon safe zone ----
//
// `tauri icon` generates the adaptive-icon foreground at the full 108dp
// canvas with the logo edge-to-edge; launchers mask that to a ~72dp circle or
// squircle, so the logo's outer strokes were visibly clipped on the phone
// (reproduced locally by simulating the mask).
//
// The padding is baked straight into the mipmap foreground PNGs (scale the
// artwork to 60% of the canvas — the 66dp guaranteed-visible safe zone — on a
// transparent square). It deliberately does NOT go through a wrapper drawable:
// the template ships res/drawable-v24/ic_launcher_foreground.xml (the Tauri
// logo vector) and a v24 qualifier beats plain drawable/ at resource
// resolution — the first inset attempt pointed the adaptive icon at
// @drawable/ic_launcher_foreground and phones rendered the template's logo
// instead of ours.
const resDir = join(mainDir, "res");
const iconMarkerFile = join(genDir, ".paperling-icons-padded");
const foregrounds = ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]
    .map((density) => ({ density, path: join(resDir, `mipmap-${density}`, "ic_launcher_foreground.png") }))
    .filter(({ path }) => existsSync(path));
if (!foregrounds.length) {
    fail("No mipmap-*/ic_launcher_foreground.png found. Copy launcher icons before patching.", "", resDir);
}
if (!existsSync(join(resDir, "values", "ic_launcher_background.xml"))) {
    fail("values/ic_launcher_background.xml missing. The adaptive icon needs a background color.", "", resDir);
}

// Record exactly which images received the padding. A timestamp cannot
// distinguish current assets from a subsequent icon copy or a partial run.
const SAFE_ZONE_FRACTION = 0.6;
const fingerprint = (buffers) => JSON.stringify({
    fraction: SAFE_ZONE_FRACTION,
    icons: buffers.map((bytes, i) => [foregrounds[i].density, createHash("sha256").update(bytes).digest("hex")]),
});
const originals = foregrounds.map(({ path }) => readFileSync(path));
const padded = [];
if (existsSync(iconMarkerFile)) {
    if (readTemplate(iconMarkerFile).trim() !== fingerprint(originals)) {
        fail("Outdated launcher icon marker. Copy fresh icons into a clean Android project before patching.", "", iconMarkerFile);
    }
} else {
    const sharp = (await import("sharp")).default;
    for (const bytes of originals) {
        const { width, height } = await sharp(bytes).metadata();
        if (!width || !height) fail("Cannot read launcher icon dimensions.", "", resDir);
        const inner = Math.max(1, Math.round(Math.min(width, height) * SAFE_ZONE_FRACTION));
        const content = await sharp(bytes).resize(inner, inner, { fit: "inside" }).png().toBuffer();
        const background = { r: 0, g: 0, b: 0, alpha: 0 };
        padded.push(await sharp({ create: { width, height, channels: 4, background } })
            .composite([{ input: content, gravity: "centre" }]).png().toBuffer());
    }
}

const ADAPTIVE_ICON_XML = `\
<?xml version="1.0" encoding="utf-8"?>
<!-- ${MANIFEST_MARKER}: foreground baked with safe-zone padding by the CI patch. -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <foreground android:drawable="@mipmap/ic_launcher_foreground" />
    <background android:drawable="@color/ic_launcher_background" />
</adaptive-icon>
`;

// AGP loads the app module's .pro files. The webview discovers these
// methods by name and runtime annotation, including on an anonymous object.
const bridgeRulesPath = join(genDir, "app", "paperling-bridge.pro");
const bridgeRules = `-keepattributes RuntimeVisibleAnnotations
-keepclassmembers class * {
    @android.webkit.JavascriptInterface public <methods>;
}
`;
const existingRules = existsSync(bridgeRulesPath);
if (existingRules && lf(readTemplate(bridgeRulesPath)) !== bridgeRules) {
    fail("Unexpected Android bridge rules. Regenerate the Android project.", "", bridgeRulesPath);
}

// All checks succeeded. Refresh generated XML even on a repeat run, e.g.
// after an interrupted copy left old backup rules or missing round artwork.
const xmlDir = join(resDir, "xml");
const adaptiveDir = join(resDir, "mipmap-anydpi-v26");
if (!existingRules) writeFileSync(bridgeRulesPath, bridgeRules, { flag: "wx" });
mkdirSync(xmlDir, { recursive: true });
mkdirSync(adaptiveDir, { recursive: true });
writeFileSync(join(xmlDir, "paperling_backup_rules.xml"), BACKUP_RULES_XML);
writeFileSync(join(xmlDir, "paperling_data_extraction_rules.xml"), EXTRACTION_RULES_XML);
writeFileSync(join(adaptiveDir, "ic_launcher.xml"), ADAPTIVE_ICON_XML);
writeFileSync(join(adaptiveDir, "ic_launcher_round.xml"), ADAPTIVE_ICON_XML);
if (padded.length) {
    // A crash midway now leaves detectable mismatched hashes, never an
    // unmarked half-padded set that would shrink a second time on retry.
    writeFileSync(iconMarkerFile, fingerprint(padded) + "\n");
    padded.forEach((bytes, i) => writeFileSync(foregrounds[i].path, bytes));
}
if (manifest !== lf(rawManifest)) writeFileSync(manifestPath, originalEndings(manifest, rawManifest));
if (activity !== lf(rawActivity)) writeFileSync(activityFile, originalEndings(activity, rawActivity));
console.log(`Verified MainActivity, intent filters, backup rules and ${foregrounds.length} launcher foregrounds.`);
