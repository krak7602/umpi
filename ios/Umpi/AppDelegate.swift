import Foundation
import UIKit
import UserNotifications
import WidgetKit

@MainActor
final class UmpiAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    // Created before didFinishLaunching so silent-push/BG launches do not depend on a SwiftUI scene.
    let store = CompanionStore()
    let capabilities = DeviceCapabilities()
    let t3 = T3CodeModel()
    private let backgroundSync = BackgroundSync()
    private var attached = false

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        KnockScheduler.registerCategories()
        attach(store: store, capabilities: capabilities)
        backgroundSync.register()
        application.registerForRemoteNotifications()
        return true
    }

    func attach(store: CompanionStore, capabilities: DeviceCapabilities) {
        guard !attached else { return }
        attached = true
        store.register(t3)
        capabilities.attach(store: store)
        store.configureEffects(capabilities: { [weak capabilities] in
            await capabilities?.refreshCapabilities() ?? []
        }, execute: { [weak capabilities, weak store] action in
            guard let capabilities, let store else {
                return DeviceEffectOutcome(status: "pending", result: "Device runtime is not attached")
            }
            return await capabilities.execute(action: action, jobs: store.jobs)
        }, onSnapshot: { [weak capabilities] jobs in
            await capabilities?.updateJobs(jobs)
        })
        backgroundSync.synchronize = { [weak self] in await self?.synchronize() ?? false }
        backgroundSync.reportStatus = { [weak capabilities] status in capabilities?.setBackgroundStatus(status) }
    }

    @discardableResult
    func synchronize() async -> Bool {
        guard store.isPaired, !Task.isCancelled else { return false }
        let previous = store.lastSyncedAt
        await capabilities.registerCurrentState()
        guard !Task.isCancelled else { return false }
        await store.synchronize()
        await updateWidget()
        return store.lastSyncedAt != previous
    }

    func scheduleBackgroundRefresh() { backgroundSync.schedule() }

    /// The stamp the widget content was last read at, and when.
    private var widgetRead: (stamp: String?, at: Date)?
    /// The default widget content also shows today's note, which can change outside the coordinator: without a new
    /// stamp, the content is read again after this long.
    private static let widgetInterval: TimeInterval = 5 * 60

    /// Copies what the widgets should show into the App Group and reloads them when it changed. The content is read
    /// when the state's widget stamp changed, not on every cycle: the default content costs the coordinator a read of
    /// today's note.
    private func updateWidget() async {
        guard let transport = store.chatTransport else { return }
        let stamp = store.widgetStamp
        if let widgetRead, widgetRead.stamp == stamp, Date().timeIntervalSince(widgetRead.at) < Self.widgetInterval { return }
        guard let data = try? await transport.send(path: "/api/device/widget", method: "GET", body: nil),
              let content = try? JSONDecoder().decode(WidgetContent.self, from: data) else { return }
        widgetRead = (stamp, Date())
        // The default content is stamped with the time of each read; that alone is no change to show.
        if let previous = WidgetContent.load() {
            var compared = previous
            compared.updatedAt = content.updatedAt
            if compared == content { return }
        }
        content.save()
        WidgetCenter.shared.reloadAllTimelines()
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        scheduleBackgroundRefresh()
        // The copy of the coordinator's state is written in the background; it is on disk before the app is suspended.
        store.flushStorage()
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { await capabilities.receivePushToken(deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // Provider errors can contain identifiers. Surface a bounded explanation, never log tokens/errors.
        capabilities.pushRegistrationFailed()
    }

    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        // Push payloads are wakeup hints, not executable device actions or authoritative job state.
        let completion = FetchCompletion(completionHandler)
        let work = Task { [weak self] in
            let changed = await self?.synchronize() ?? false
            completion.finish(Task.isCancelled ? .failed : (changed ? .newData : .noData))
        }
        Task {
            try? await Task.sleep(for: .seconds(25))
            work.cancel()
            completion.finish(.failed)
        }
    }

    /// While Umpi is open: a chat message is not announced when the chat is on screen (it appears there), and is
    /// announced quietly on other tabs. Knocks and other notifications still show, since they are meant to interrupt.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let isChat = notification.request.content.userInfo["chat"] != nil
        let chatVisible = await MainActor.run { ChatRequests.shared.chatVisible }
        Task { @MainActor [weak self] in await self?.synchronize() }
        if isChat { return chatVisible ? [] : [.banner, .list] }
        return [.banner, .list, .sound]
    }

    /// iOS waits for this to return before it treats the answer as handled, so the answer is written (to the durable
    /// outbox, or sent) first. A background task keeps the app running for it; iOS ends that task at its limit.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        // Mac command approvals live in trusted app UI only. A T3 Code action Umpi decided on can be approved from the
        // notification: Approve requires Face ID or the passcode (`.authenticationRequired`). Knock answers are
        // reminder outcomes, not approvals.
        let content = response.notification.request.content
        let action = response.actionIdentifier
        let isKnock = content.categoryIdentifier == KnockScheduler.category
        let reminderID = content.userInfo["reminderId"] as? String
        let version = content.userInfo["version"] as? Int
        let approvalID = (content.userInfo["approval"] as? [String: Any])?["request"] as? String
        let isApproval = content.categoryIdentifier == KnockScheduler.approvalCategory && approvalID != nil
        await answer(action: action, isKnock: isKnock, reminderID: reminderID, version: version, approvalID: isApproval ? approvalID : nil)
    }

    private func answer(action: String, isKnock: Bool, reminderID: String?, version: Int?, approvalID: String?) async {
        let background = BackgroundWork("notification answer")
        defer { background.end() }
        if let approvalID, action == KnockScheduler.ApprovalAction.approve.rawValue || action == KnockScheduler.ApprovalAction.decline.rawValue {
            do { try await t3.decide(store, approvalID, approve: action == KnockScheduler.ApprovalAction.approve.rawValue) }
            catch {
                // Nothing ran. The owner is told, as the notification they answered is gone; the card in Work still asks.
                let content = UNMutableNotificationContent()
                content.title = "Umpi"
                content.body = "Your answer did not reach Umpi, so nothing ran. Open Work to answer again."
                try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "approval-failed.\(approvalID)", content: content, trigger: nil))
            }
        } else if isKnock, let reminderID, let version {
            switch action {
            case KnockScheduler.Action.done.rawValue: await store.answerKnock(id: reminderID, version: version, action: "done")
            case KnockScheduler.Action.snooze.rawValue: await store.answerKnock(id: reminderID, version: version, action: "snooze")
            case KnockScheduler.Action.later.rawValue: await store.answerKnock(id: reminderID, version: version, action: "later")
            // Opening or dismissing the knock means it was seen: the repeats stop, and the reminder stays open.
            default: await KnockScheduler.stop(reminderID: reminderID); await synchronize()
            }
        } else {
            await synchronize()
        }
    }
}

@MainActor
private final class FetchCompletion {
    private var handler: ((UIBackgroundFetchResult) -> Void)?

    init(_ handler: @escaping (UIBackgroundFetchResult) -> Void) { self.handler = handler }

    func finish(_ result: UIBackgroundFetchResult) {
        guard let handler else { return }
        self.handler = nil
        handler(result)
    }
}
