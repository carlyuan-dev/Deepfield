// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "DeepfieldExecutionProbe",
    platforms: [.macOS("26.0")],
    products: [.executable(name: "DeepfieldExecutionProbe", targets: ["DeepfieldExecutionProbe"])],
    dependencies: [
        .package(url: "https://github.com/apple/containerization", revision: "baf212e5a8e432e539beee325050aa26443a154d"),
        .package(url: "https://github.com/apple/swift-argument-parser.git", exact: "1.8.2"),
    ],
    targets: [.executableTarget(name: "DeepfieldExecutionProbe", dependencies: [
        .product(name: "Containerization", package: "containerization"),
        .product(name: "ContainerizationOCI", package: "containerization"),
        .product(name: "ArgumentParser", package: "swift-argument-parser"),
    ])]
)
