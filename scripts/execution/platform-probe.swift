import Foundation
import Virtualization
import Security
let task = SecTaskCreateFromSelf(nil)
let entitlement = task.flatMap { SecTaskCopyValueForEntitlement($0, "com.apple.security.virtualization" as CFString, nil) } as? Bool ?? false
let report: [String: Any] = [
  "schemaVersion": 1,
  "virtualizationSupported": VZVirtualMachine.isSupported,
  "virtualizationEntitlement": entitlement,
  "osVersion": ProcessInfo.processInfo.operatingSystemVersionString,
  "vmStarted": false
]
let data = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
print(String(decoding: data, as: UTF8.self))
