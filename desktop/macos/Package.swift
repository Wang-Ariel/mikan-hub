// swift-tools-version:5.9
// Mikan Hub native macOS menu-bar client (「小橘传书」).
// Zero third-party dependencies: Foundation / Security in MikanHubCore,
// SwiftUI / AppKit / WebKit (main window) / UserNotifications / ServiceManagement / Carbon (hotkey) in MikanHubApp.
import PackageDescription

let package = Package(
    name: "MikanHub",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(name: "MikanHubCore", targets: ["MikanHubCore"]),
        .executable(name: "MikanHubApp", targets: ["MikanHubApp"]),
    ],
    targets: [
        .target(
            name: "MikanHubCore",
            path: "Sources/MikanHubCore"
        ),
        .executableTarget(
            name: "MikanHubApp",
            dependencies: ["MikanHubCore"],
            path: "Sources/MikanHubApp",
            linkerSettings: [.linkedFramework("WebKit")]
        ),
        .testTarget(
            name: "MikanHubCoreTests",
            dependencies: ["MikanHubCore"],
            path: "Tests/MikanHubCoreTests"
        ),
    ]
)
