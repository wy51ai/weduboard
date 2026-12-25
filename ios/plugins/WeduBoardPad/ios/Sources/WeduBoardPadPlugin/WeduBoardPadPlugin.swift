import Foundation
import Capacitor

/**
 * WeduBoard iPad 本地插件：
 * - share：把导出文件交给系统分享面板（iPad 上 UIActivityViewController 必须指定弹出框锚点，否则崩溃）；
 * - resume：应用回到前台时通知 WebView，驱动存储层补发待同步改动。
 */
@objc(WeduBoardPadPlugin)
public class WeduBoardPadPlugin: CAPPlugin, CAPBridgedPlugin {
    // jsName 必须与页面侧调用名一致（shell.js 的 nativePromise('WeduBoardPad', …)）；
    // 不声明时默认取类名 WeduBoardPadPlugin，运行时会报「Error loading plugin WeduBoardPad」。
    public let identifier = "WeduBoardPadPlugin"
    public let jsName = "WeduBoardPad"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "share", returnType: CAPPluginReturnPromise)
    ]

    private var resumeObserver: NSObjectProtocol?

    override public func load() {
        resumeObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.notifyListeners("resume", data: JSObject())
        }
    }

    deinit {
        if let observer = resumeObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    @objc func share(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), !name.isEmpty else {
            call.reject("缺少文件名")
            return
        }
        let mime = call.getString("mimeType") ?? "application/octet-stream"
        guard let base64 = call.getString("base64"), let data = Data(base64Encoded: base64) else {
            call.reject("文件数据无效")
            return
        }
        // 文件名由页面生成（含标题与日期）；取最后一段防止路径穿越
        let safeName = (name as NSString).lastPathComponent
        let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent(safeName)
        do {
            try data.write(to: fileURL, options: .atomic)
        } catch {
            call.reject("写入临时文件失败：\(error.localizedDescription)")
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.reject("插件已释放")
                return
            }
            let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
            activity.completionWithItemsHandler = { _, completed, _, _ in
                try? FileManager.default.removeItem(at: fileURL)
                call.resolve(["completed": completed, "mimeType": mime])
            }
            // iPad 必须为弹出框指定锚点
            if let popover = activity.popoverPresentationController {
                let view = self.bridge?.viewController?.view
                popover.sourceView = view
                if let view = view {
                    popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 80, width: 1, height: 1)
                }
                popover.permittedArrowDirections = []
            }
            self.bridge?.viewController?.present(activity, animated: true)
        }
    }
}
