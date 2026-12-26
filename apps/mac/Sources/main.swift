// searchbr for macOS: a window around the same web app, with the index inside the app bundle.
// Pages are served from Contents/Resources/site through a custom scheme (searchbr://app/...) that answers HTTP
// Range requests, so the engine reads the index by byte ranges exactly as it does on the web, and works offline.
// Links to result sites open in the default browser.

import AppKit
import UniformTypeIdentifiers
import WebKit

let scheme = "searchbr"

/// Parses "bytes=START-" or "bytes=START-END". Returns nil for anything else (suffix and multi ranges included).
func parseRange(_ header: String?) -> (UInt64, UInt64?)? {
    guard let header, header.hasPrefix("bytes="), !header.contains(",") else { return nil }
    let parts = header.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
    guard parts.count == 2, let start = UInt64(parts[0]) else { return nil }
    if parts[1].isEmpty { return (start, nil) }
    guard let end = UInt64(parts[1]), end >= start else { return nil }
    return (start, end)
}

final class SiteSchemeHandler: NSObject, WKURLSchemeHandler {
    let root: URL

    init(root: URL) {
        self.root = root.standardizedFileURL
    }

    private func mime(for url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        default: return "application/octet-stream"
        }
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return task.didFailWithError(URLError(.badURL)) }
        var path = url.path.removingPercentEncoding ?? url.path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let file = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
        // Never serve anything outside the site folder.
        guard file.path.hasPrefix(root.path + "/"), let handle = try? FileHandle(forReadingFrom: file) else {
            let response = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: [:])!
            task.didReceive(response)
            task.didReceive(Data())
            task.didFinish()
            return
        }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        var headers = ["Content-Type": mime(for: file), "Accept-Ranges": "bytes", "Cache-Control": "no-cache"]
        var status = 200
        var data: Data

        if let (start, last) = parseRange(task.request.value(forHTTPHeaderField: "Range")), start < size {
            let end = min(last ?? (size - 1), size - 1)
            try? handle.seek(toOffset: start)
            data = (try? handle.read(upToCount: Int(end - start + 1))) ?? Data()
            status = 206
            headers["Content-Range"] = "bytes \(start)-\(end)/\(size)"
        } else {
            try? handle.seek(toOffset: 0)
            data = (try? handle.readToEnd()) ?? Data()
        }
        headers["Content-Length"] = String(data.count)
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        task.didReceive(response)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

final class Bridge: NSObject, WKScriptMessageHandler {
    // The page only checks that this handler exists (to leave room for the window buttons).
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {}
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    let bridge = Bridge()

    func applicationDidFinishLaunching(_ notification: Notification) {
        let site = Bundle.main.resourceURL!.appendingPathComponent("site")
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(SiteSchemeHandler(root: site), forURLScheme: scheme)
        config.userContentController.add(bridge, name: "searchbr")
        config.websiteDataStore = .default()

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.allowsMagnification = true

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.title = "searchbr"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.backgroundColor = NSColor(red: 0x12 / 255, green: 0x30 / 255, blue: 0x29 / 255, alpha: 1)
        window.appearance = NSAppearance(named: .darkAqua)
        window.minSize = NSSize(width: 820, height: 560)
        window.contentView = webView
        window.setFrameAutosaveName("searchbr.main")
        if !window.setFrameUsingName("searchbr.main") { window.center() }
        window.makeKeyAndOrderFront(nil)

        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--selftest"), i + 2 < args.count {
            selfTest(query: args[i + 1], snapshot: URL(fileURLWithPath: args[i + 2]))
            return
        }
        webView.load(URLRequest(url: URL(string: "\(scheme)://app/index.html")!))
        buildMenu()
        NSApp.activate(ignoringOtherApps: true)
    }

    // Build check: `searchbr --selftest "query" out.png` runs one search inside the app, prints what the page
    // shows, saves a picture of the window and quits. Exit code 0 only if results came back.
    func selfTest(query: String, snapshot: URL) {
        let q = query.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed) ?? ""
        webView.load(URLRequest(url: URL(string: "\(scheme)://app/index.html#q=\(q)")!))
        var tries = 0
        func poll() {
            tries += 1
            let js = "JSON.stringify({n: document.querySelectorAll('.result').length, first: document.querySelector('.result .title')?.textContent ?? '', line: document.querySelector('.byteline')?.textContent ?? '', error: document.querySelector('.empty')?.textContent ?? ''})"
            webView.evaluateJavaScript(js) { value, _ in
                let text = value as? String ?? "{}"
                let done = text.contains("\"n\":") && !text.contains("\"n\":0")
                if done || tries > 40 {
                    print(text)
                    self.webView.takeSnapshot(with: nil) { image, _ in
                        if let tiff = image?.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
                           let png = rep.representation(using: .png, properties: [:]) { try? png.write(to: snapshot) }
                        exit(done ? 0 : 1)
                    }
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: poll)
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: poll)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // Result links: open in the default browser, never inside the app.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, url.scheme == "http" || url.scheme == "https" {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
        return nil
    }

    @objc func newSearch(_ sender: Any?) {
        webView.evaluateJavaScript("location.hash = '#'; setTimeout(() => document.getElementById('q')?.focus(), 50)")
    }

    @objc func reloadPage(_ sender: Any?) { webView.reload() }

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Sobre o searchbr", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Ocultar searchbr", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Encerrar searchbr", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let fileItem = NSMenuItem()
        let fileMenu = NSMenu(title: "Arquivo")
        fileMenu.addItem(withTitle: "Nova busca", action: #selector(newSearch(_:)), keyEquivalent: "t")
        fileMenu.addItem(withTitle: "Fechar janela", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu
        main.addItem(fileItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Editar")
        editMenu.addItem(withTitle: "Desfazer", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Recortar", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copiar", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Colar", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Selecionar tudo", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "Visualizar")
        viewMenu.addItem(withTitle: "Recarregar", action: #selector(reloadPage(_:)), keyEquivalent: "r")
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
