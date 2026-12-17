package com.tonyq.betteragentterminal

import android.app.Activity
import android.content.Intent
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.util.Base64
import java.util.UUID

class DocumentPreviewProvider : FileProvider()

class FileExporterModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {

    companion object {
        const val NAME = "FileExporter"
        private const val CREATE_FILE_REQUEST = 4172
    }

    private var pendingBytes: ByteArray? = null
    private var pendingPromise: Promise? = null

    private val activityEventListener = object : BaseActivityEventListener() {
        override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
            if (requestCode != CREATE_FILE_REQUEST) return

            val promise = pendingPromise ?: return
            val bytes = pendingBytes ?: return
            pendingPromise = null
            pendingBytes = null

            if (resultCode != Activity.RESULT_OK || data?.data == null) {
                promise.resolve(null)
                return
            }

            val uri = data.data!!
            try {
                context.contentResolver.openOutputStream(uri, "w")?.use { output ->
                    output.write(bytes)
                } ?: throw IllegalStateException("Unable to open the selected file")
                promise.resolve(uri.toString())
            } catch (error: Exception) {
                promise.reject("E_FILE_EXPORT_WRITE", error.message, error)
            }
        }
    }

    init {
        context.addActivityEventListener(activityEventListener)
    }

    override fun getName() = NAME

    @ReactMethod
    fun openBase64(dataBase64: String, fileName: String, promise: Promise) {
        val safeName = File(fileName).name
        val mime = when (File(safeName).extension.lowercase()) {
            "pdf" -> "application/pdf"
            "doc" -> "application/msword"
            "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            else -> return promise.reject("E_DOCUMENT_TYPE", "Unsupported document type")
        }
        val root = File(context.cacheDir, "bat-document-preview")
        val directory = File(root, UUID.randomUUID().toString())
        try {
            val activity = context.currentActivity ?: error("No activity available")
            // Readers can reopen a URI after launch. Keep each copy isolated and
            // prune old previews on the next open without touching saved files.
            val cutoff = System.currentTimeMillis() - 86_400_000L
            root.listFiles()?.filter { it.lastModified() < cutoff }?.forEach { it.deleteRecursively() }
            check(directory.mkdirs()) { "Cannot create preview directory" }
            val file = File(directory, safeName)
            file.writeBytes(Base64.getDecoder().decode(dataBase64))
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.documents", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mime)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(intent)
            promise.resolve(null)
        } catch (error: Exception) {
            directory.deleteRecursively()
            promise.reject("E_DOCUMENT_OPEN", error.message, error)
        }
    }

    @ReactMethod
    fun saveBase64(dataBase64: String, fileName: String, promise: Promise) {
        if (pendingPromise != null) {
            promise.reject("E_FILE_EXPORT_BUSY", "Another file export is already open")
            return
        }

        val bytes = try {
            Base64.getDecoder().decode(dataBase64)
        } catch (error: IllegalArgumentException) {
            promise.reject("E_FILE_EXPORT_DATA", "Invalid base64 file data", error)
            return
        }

        val activity = context.currentActivity
        if (activity == null) {
            promise.reject("E_FILE_EXPORT_ACTIVITY", "No activity is available to save the file")
            return
        }

        val safeName = File(fileName).name.ifBlank { "download" }
        val extension = safeName.substringAfterLast('.', "").lowercase()
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
            ?: "application/octet-stream"
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime
            putExtra(Intent.EXTRA_TITLE, safeName)
        }

        pendingBytes = bytes
        pendingPromise = promise
        try {
            activity.startActivityForResult(intent, CREATE_FILE_REQUEST)
        } catch (error: Exception) {
            pendingBytes = null
            pendingPromise = null
            promise.reject("E_FILE_EXPORT_OPEN", error.message, error)
        }
    }
}
