import Foundation
import QuickLook
import React
import UIKit

private final class DocumentPreviewSource: NSObject, QLPreviewControllerDataSource {
  let url: URL

  init(url: URL) {
    self.url = url
    super.init()
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
    return url as NSURL
  }
}

@objc(FileExporter)
class FileExporter: NSObject, UIDocumentPickerDelegate, QLPreviewControllerDelegate {
  private var pendingResolve: RCTPromiseResolveBlock?
  private var temporaryDirectory: URL?
  private var previewSource: DocumentPreviewSource?

  @objc
  static func requiresMainQueueSetup() -> Bool {
    return true
  }

  @objc(openBase64:fileName:resolver:rejecter:)
  func openBase64(
    _ dataBase64: String,
    fileName: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    presentFile(dataBase64, fileName: fileName, preview: true, resolve: resolve, reject: reject)
  }

  @objc(saveBase64:fileName:resolver:rejecter:)
  func saveBase64(
    _ dataBase64: String,
    fileName: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    presentFile(dataBase64, fileName: fileName, preview: false, resolve: resolve, reject: reject)
  }

  private func presentFile(
    _ dataBase64: String,
    fileName: String,
    preview: Bool,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard let data = Data(base64Encoded: dataBase64) else {
        reject("E_FILE_EXPORT_DATA", "Invalid base64 file data", nil)
        return
      }
      let name = URL(fileURLWithPath: fileName).lastPathComponent
      let safeName = ["", ".", "..", "/"].contains(name) ? "download" : name
      let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("bat-file-export-\(UUID().uuidString)", isDirectory: true)
      let fileURL = directory.appendingPathComponent(safeName)
      do {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try data.write(to: fileURL, options: .atomic)
      } catch {
        try? FileManager.default.removeItem(at: directory)
        reject("E_FILE_EXPORT_WRITE", error.localizedDescription, error)
        return
      }
      DispatchQueue.main.async {
        self.showFile(fileURL, preview: preview, resolve: resolve, reject: reject)
      }
    }
  }

  private func showFile(
    _ fileURL: URL,
    preview: Bool,
    resolve: @escaping RCTPromiseResolveBlock,
    reject: @escaping RCTPromiseRejectBlock
  ) {
    let directory = fileURL.deletingLastPathComponent()
    guard pendingResolve == nil else {
      try? FileManager.default.removeItem(at: directory)
      reject("E_FILE_EXPORT_BUSY", "Another file export is already open", nil)
      return
    }
    guard let presenter = topViewController(), presenter.viewIfLoaded?.window != nil,
          !presenter.isBeingDismissed else {
      try? FileManager.default.removeItem(at: directory)
      reject("E_FILE_EXPORT_VIEW", "No view controller is available", nil)
      return
    }

    let controller: UIViewController
    if preview {
      guard ["doc", "docx", "pdf"].contains(fileURL.pathExtension.lowercased()),
            QLPreviewController.canPreview(fileURL as NSURL) else {
        try? FileManager.default.removeItem(at: directory)
        reject("E_DOCUMENT_TYPE", "Cannot preview document", nil)
        return
      }
      let viewer = QLPreviewController()
      previewSource = DocumentPreviewSource(url: fileURL)
      viewer.dataSource = previewSource
      viewer.delegate = self
      viewer.modalPresentationStyle = .fullScreen
      controller = viewer
    } else {
      let picker = UIDocumentPickerViewController(forExporting: [fileURL], asCopy: true)
      picker.delegate = self
      controller = picker
    }
    pendingResolve = resolve
    temporaryDirectory = directory
    presenter.present(controller, animated: true)
  }

  func previewControllerDidDismiss(_ controller: QLPreviewController) {
    previewSource = nil
    finish(with: nil)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(with: urls.first?.absoluteString)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(with: nil)
  }

  private func finish(with uri: String?) {
    pendingResolve?(uri)
    pendingResolve = nil
    if let directory = temporaryDirectory {
      try? FileManager.default.removeItem(at: directory)
    }
    temporaryDirectory = nil
  }

  private func topViewController() -> UIViewController? {
    let root = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: { $0.isKeyWindow })?
      .rootViewController
    var current = root
    while let presented = current?.presentedViewController {
      current = presented
    }
    return current
  }
}
