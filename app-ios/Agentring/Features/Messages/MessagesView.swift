import AgentringKit
import SwiftData
import SwiftUI

/// The conversation as an operator log: time, sender, text. Newest at the bottom.
struct MessagesView: View {
    @Query(sort: [SortDescriptor(\StoredMessage.createdAt), SortDescriptor(\StoredMessage.msgID)])
    private var messages: [StoredMessage]

    enum LoadState: Equatable {
        case idle, loading, failed(String)
    }

    @State private var load: LoadState = .idle
    @State private var draft = ""
    @FocusState private var composerFocused: Bool

    private let store = MessageStore.shared
    private var pairing: Pairing? { PairingStore.shared.current }
    private var agentName: String { pairing?.agentName ?? String(localized: "the agent") }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if case .failed(let message) = load {
                            ErrorBanner(message, detail: pairing?.relayHost, onRetry: { Task { await refresh() } },
                                        onDismiss: { load = .idle })
                                .padding(Theme.Spacing.l)
                        }
                        if messages.isEmpty {
                            if load == .loading {
                                LoadingRow("Loading messages")
                            } else {
                                EmptyStateView("No messages yet",
                                               message: "Messages from \(agentName) show up here. Try agentring msg \"hello\" on its computer.",
                                               systemImage: "tray")
                            }
                        }
                        ForEach(Array(messages.enumerated()), id: \.element.msgID) { index, m in
                            if index == 0 || !Calendar.current.isDate(m.date, inSameDayAs: messages[index - 1].date) {
                                DayHeader(date: m.date)
                            }
                            LogLine(message: m, agentName: agentName, replied: replied(to: m)) {
                                retry(m)
                            }
                            .id(m.msgID)
                            .accessibilityIdentifier("messages.line")
                        }
                    }
                    .padding(.bottom, Theme.Spacing.s)
                    .frame(maxWidth: 720)
                    .frame(maxWidth: .infinity)
                }
                .refreshable { await refresh() }
                .scrollDismissesKeyboard(.immediately)
                .accessibilityIdentifier("messages.list")
                .onAppear { scrollToEnd(proxy, animated: false) }
                .onChange(of: messages.last?.msgID) {
                    scrollToEnd(proxy, animated: true)
                    markRead()
                }
                // The keyboard changes the visible height; keep the newest line in view.
                .onChange(of: composerFocused) { scrollToEnd(proxy, animated: true) }
            }
            HairlineDivider()
            composer
        }
        .panelBackground()
        .navigationTitle(Text("Messages"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(Palette.panel, for: .navigationBar)
        .onAppear {
            AppModel.shared.messagesVisible = true
            markRead()
        }
        .onDisappear { AppModel.shared.messagesVisible = false }
        .task { await refresh() }
    }

    // MARK: - Composer

    private var composer: some View {
        HStack(alignment: .bottom, spacing: Theme.Spacing.s) {
            TextField("Message", text: $draft, prompt: Text("Message to \(agentName)").foregroundStyle(Palette.mutedText), axis: .vertical)
                .font(Theme.Fonts.body)
                .foregroundStyle(Palette.graphite)
                .lineLimit(1...6)
                .focused($composerFocused)
                .accessibilityIdentifier("messages.composer")
                .padding(.horizontal, Theme.Spacing.m)
                .padding(.vertical, Theme.Spacing.s + 2)
                .frame(minHeight: Theme.Metrics.minTapTarget)
                .background(Palette.steel, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
                .overlay(RoundedRectangle(cornerRadius: Theme.Radius.control)
                    .strokeBorder(composerFocused ? Palette.graphite : Palette.mutedText, lineWidth: Theme.Metrics.hairline))
            Button("Send") { send() }
                .buttonStyle(.primary(fullWidth: false))
                .accessibilityIdentifier("messages.send")
                .disabled(trimmedDraft.isEmpty || pairing == nil)
        }
        .padding(.horizontal, Theme.Spacing.l)
        .padding(.vertical, Theme.Spacing.s)
        .background(Palette.panel)
    }

    private var trimmedDraft: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    // MARK: - Actions

    private func send() {
        let text = trimmedDraft
        guard !text.isEmpty, let api = pairing?.api() else { return }
        draft = ""
        Task {
            // A failure leaves the row in the outbox, marked failed with Retry.
            _ = try? await store.send(text: text, api: api)
        }
    }

    private func retry(_ m: StoredMessage) {
        guard let cid = m.clientMsgID, let api = pairing?.api() else { return }
        Task { await store.retry(clientMsgID: cid, api: api) }
    }

    private func refresh() async {
        guard let pairing else { return }
        if messages.isEmpty { load = .loading }
        do {
            try await store.refresh(api: pairing.api())
            load = .idle
            markRead()
        } catch let e as RelayAPIError where e.isUnauthorized {
            AppModel.shared.handleRevoked()
        } catch {
            load = .failed(ErrorText.describe(error, host: pairing.relayHost))
        }
    }

    private func markRead() {
        guard let api = pairing?.api(), store.unreadCount > 0 else { return }
        Task { await store.markAgentMessagesRead(api: api) }
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy, animated: Bool) {
        guard let last = messages.last?.msgID else { return }
        if animated {
            withAnimation(.default) { proxy.scrollTo(last, anchor: .bottom) }
        } else {
            proxy.scrollTo(last, anchor: .bottom)
        }
    }

    private func replied(to m: StoredMessage) -> String? {
        guard let id = m.replyTo else { return nil }
        return messages.first { $0.msgID == id }?.text
    }
}

private struct DayHeader: View {
    let date: Date

    var body: some View {
        Group {
            if Calendar.current.isDateInToday(date) {
                Text("Today")
            } else if Calendar.current.isDateInYesterday(date) {
                Text("Yesterday")
            } else {
                Text(date.formatted(date: .abbreviated, time: .omitted))
            }
        }
        .font(Theme.Fonts.sectionHeader)
        .foregroundStyle(Palette.mutedText)
        .padding(.horizontal, Theme.Spacing.l)
        .padding(.top, Theme.Spacing.l)
        .padding(.bottom, Theme.Spacing.xs)
        .accessibilityAddTraits(.isHeader)
    }
}

/// One log line: a fixed time column in SF Mono, then sender and text.
private struct LogLine: View {
    let message: StoredMessage
    let agentName: String
    let replied: String?
    let retry: () -> Void

    @ScaledMetric(relativeTo: .footnote) private var timeColumn: CGFloat = 44

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Spacing.m) {
                Text(verbatim: Clock.time(message.date))
                    .identifierStyle(.footnote)
                    .lineLimit(1)
                    .fixedSize()
                    .frame(minWidth: timeColumn, alignment: .leading)
                VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                    HStack(spacing: Theme.Spacing.s) {
                        Group {
                            if message.fromAgent { Text(verbatim: agentName) } else { Text("You") }
                        }
                        .font(Theme.Fonts.secondary.weight(.semibold))
                        .foregroundStyle(Palette.graphite)
                        if message.fromAgent && message.readAt == nil {
                            StatusLED(.alert, size: 8, label: "Unread")
                        }
                    }
                    if let replied {
                        Text("Re: \(replied)")
                            .font(Theme.Fonts.caption)
                            .foregroundStyle(Palette.mutedText)
                            .lineLimit(1)
                    }
                    Text(verbatim: message.truncated ? message.text + "…" : message.text)
                        .font(Theme.Fonts.body)
                        .foregroundStyle(Palette.graphite)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    footer
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.Spacing.l)
            .padding(.vertical, Theme.Spacing.m)
            .background(message.fromAgent ? Color.clear : Palette.steel)
            HairlineDivider()
        }
        .accessibilityElement(children: .combine)
        .accessibilityActions {
            if message.sendState == .failed { Button("Retry", action: retry) }
        }
        .task(id: message.truncated) {
            if message.truncated, let api = PairingStore.shared.current?.api() {
                await MessageStore.shared.fetchFullText(msgID: message.msgID, api: api)
            }
        }
    }

    @ViewBuilder private var footer: some View {
        if message.truncated {
            Text("Loading the full text")
                .font(Theme.Fonts.caption)
                .foregroundStyle(Palette.mutedText)
        } else if !message.fromAgent {
            switch message.sendState {
            case .sending:
                HStack(spacing: Theme.Spacing.s) {
                    StatusLED(.connecting, size: 8, label: "Sending")
                    Text("Sending").font(Theme.Fonts.caption).foregroundStyle(Palette.mutedText)
                }
            case .failed:
                VStack(alignment: .leading, spacing: Theme.Spacing.xs) {
                    HStack(spacing: Theme.Spacing.s) {
                        StatusLED(.alert, size: 8, label: "Not sent")
                        Text("Not sent").font(Theme.Fonts.caption.weight(.semibold)).foregroundStyle(Palette.signal)
                    }
                    if let error = message.sendError {
                        Text(verbatim: error).font(Theme.Fonts.caption).foregroundStyle(Palette.mutedText)
                    }
                    Button("Retry", action: retry)
                        .buttonStyle(.secondary(fullWidth: false))
                }
            case .sent:
                if message.readAt != nil {
                    Text("Read").font(Theme.Fonts.caption).foregroundStyle(Palette.mutedText)
                }
            }
        }
    }
}
