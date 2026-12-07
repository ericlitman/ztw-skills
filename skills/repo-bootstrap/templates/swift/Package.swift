// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "{{MODULE}}",
    products: [
        .library(name: "{{MODULE}}", targets: ["{{MODULE}}"]),
    ],
    targets: [
        .target(name: "{{MODULE}}"),
        .testTarget(name: "{{MODULE}}Tests", dependencies: ["{{MODULE}}"]),
    ]
)
