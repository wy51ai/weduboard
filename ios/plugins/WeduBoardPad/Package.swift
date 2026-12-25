// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "WeduboardPad",
    platforms: [.iOS(.v16)],
    products: [
        .library(
            name: "WeduboardPad",
            targets: ["WeduboardPadPlugin"])
    ],
    dependencies: [
        // 与 @capawesome/capacitor-nodejs 相同的引用方式：指向应用工程的 capacitor-ios 符号链接
        .package(name: "capacitor-ios", path: "../../App/CapApp-SPM/symlinks/capacitor-ios")
    ],
    targets: [
        .target(
            name: "WeduboardPadPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-ios")
            ],
            path: "ios/Sources/WeduBoardPadPlugin")
    ]
)
