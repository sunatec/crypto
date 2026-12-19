import Foundation
import Vision
import AppKit

// Usage: ocr <image.png> [x y w h in normalized 0..1 coordinates, origin bottom-left]
guard CommandLine.arguments.count >= 2 else {
    print("usage: ocr <image> [x y w h]")
    exit(1)
}
let path = CommandLine.arguments[1]
guard let img = NSImage(contentsOfFile: path),
      let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    print("cannot read image")
    exit(1)
}

var rect = CGRect(x: 0, y: 0, width: 1, height: 1)
if CommandLine.arguments.count >= 6 {
    let x = Double(CommandLine.arguments[2]) ?? 0
    let y = Double(CommandLine.arguments[3]) ?? 0
    let w = Double(CommandLine.arguments[4]) ?? 1
    let h = Double(CommandLine.arguments[5]) ?? 1
    rect = CGRect(x: x, y: y, width: w, height: h)
}

// Crop first so OCR only sees the region of interest.
var work = cg
if rect != CGRect(x: 0, y: 0, width: 1, height: 1) {
    let W = CGFloat(cg.width), H = CGFloat(cg.height)
    let px = CGRect(x: rect.minX * W, y: rect.minY * H, width: rect.width * W, height: rect.height * H)
    if let cropped = cg.cropping(to: px) { work = cropped }
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
request.recognitionLanguages = ["zh-Hans", "en-US"]
if #available(macOS 13.0, *) { request.revision = VNRecognizeTextRequestRevision3 }

let handler = VNImageRequestHandler(cgImage: work, options: [:])
do {
    try handler.perform([request])
    guard let obs = request.results else { exit(0) }
    // Sort top-to-bottom, then left-to-right.
    let sorted = obs.sorted { a, b in
        if abs(a.boundingBox.midY - b.boundingBox.midY) > 0.01 {
            return a.boundingBox.midY > b.boundingBox.midY
        }
        return a.boundingBox.minX < b.boundingBox.minX
    }
    for o in sorted {
        if let top = o.topCandidates(1).first {
            print(String(format: "[%.3f,%.3f] %@", o.boundingBox.minX, o.boundingBox.midY, top.string))
        }
    }
} catch {
    print("ocr error: \(error)")
    exit(1)
}
