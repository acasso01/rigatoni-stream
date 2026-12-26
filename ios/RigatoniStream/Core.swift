import Foundation
import Combine
import Security

enum TransportPolicy {
    static func permits(_ url: URL, settings: [String: Any]? = Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any]) -> Bool {
        guard ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil,
              url.user == nil, url.password == nil else { return false }
        if url.scheme?.lowercased() == "https" { return true }
        guard url.scheme?.lowercased() == "http" else { return false }
        // User-entered provider hosts cannot be enumerated at build time.
        // NSAllowsArbitraryLoads covers URLSession and AVFoundation. Finer ATS
        // keys (NSAllowsArbitraryLoadsForMedia, NSExceptionDomains) make this
        // key ignored on iOS 10+ and would block player_api.php again.
        if settings?["NSAllowsArbitraryLoads"] as? Bool == true { return true }
        guard let host = url.host?.lowercased(),
              let exceptions = settings?["NSExceptionDomains"] as? [String: Any],
              let rule = exceptions[host] as? [String: Any] else { return false }
        return rule["NSExceptionAllowsInsecureHTTPLoads"] as? Bool == true && rule["NSIncludesSubdomains"] as? Bool != true
    }
}

/// Direct provider transport. Catalog, XMLTV and playback talk to the host
/// the user typed. Nothing here is routed through Supabase or the gateway.
enum ProviderHTTP {
    /// Xtream panels often answer URLSession's CFNetwork user agent with
    /// HTTP 513 (line blocked). The same panel accepts VLC's agent.
    static let userAgent = "VLC/3.0.20 LibVLC/3.0.20"

    static func endpoint(_ url: URL) -> String {
        let host = url.host ?? "the provider"
        if let port = url.port { return "\(host):\(port)" }
        return host
    }

    static func request(url: URL, headers: [String: String] = [:], method: String = "GET") -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        headers.forEach { request.setValue($0.value, forHTTPHeaderField: $0.key) }
        if request.value(forHTTPHeaderField: "User-Agent") == nil {
            request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        }
        if request.value(forHTTPHeaderField: "Accept") == nil {
            request.setValue("*/*", forHTTPHeaderField: "Accept")
        }
        return request
    }

    /// Redirects must keep the player user agent. Some panels 513 a request
    /// whose agent changes mid-redirect, and they must keep the original port.
    static func redirected(_ request: URLRequest, userAgent chosen: String) -> URLRequest {
        var next = request
        next.setValue(chosen, forHTTPHeaderField: "User-Agent")
        return next
    }

    static func playerArguments(extra: [String] = []) -> [String] {
        ["--quiet", "--no-video-title-show", "--http-user-agent=\(userAgent)"] + extra
    }

    static func mediaOptions(cache: Int) -> [String: Any] {
        ["network-caching": cache, "http-user-agent": userAgent]
    }

    static func httpFailure(status: Int, url: URL) -> String {
        let host = endpoint(url)
        let direct = "Ant Streams connected directly to \(host); no gateway was used."
        switch status {
        case 401, 403:
            return "Provider access was denied (HTTP \(status) from \(host)). Check your credentials or subscription. \(direct)"
        case 512, 513:
            return "The provider blocked this connection (HTTP \(status) from \(host)). \(direct) Check the username, password, port, and that this line is not already playing somewhere else."
        case 429:
            return "The provider is rate limiting requests (HTTP \(status) from \(host)). Wait before retrying. \(direct)"
        case 500...599:
            return "The provider server returned HTTP \(status) from \(host). \(direct) Check the provider URL and port, or contact the provider."
        default:
            return "Provider request failed (HTTP \(status) from \(host)). \(direct)"
        }
    }

    static func transportFailure(_ error: Error, url: URL) -> String {
        let host = endpoint(url)
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorAppTransportSecurityRequiresSecureConnection {
            return "HTTP to \(host) was blocked by this app build (error \(ns.code)). Direct HTTP needs NSAllowsArbitraryLoads in the built Info.plist. No gateway was used."
        }
        let scheme = url.scheme ?? "http"
        return "Could not reach \(host) over \(scheme) (error \(ns.code)). Ant Streams connects directly; no gateway was used."
    }

    /// Scheme, host, port and path as entered. Does not rewrite http to https
    /// and does not drop a non-standard port when the trailing slash is removed.
    static func canonicalServer(_ url: URL) -> String {
        var parts = URLComponents()
        parts.scheme = url.scheme?.lowercased()
        parts.host = url.host
        parts.port = url.port
        let path = url.path
        if !path.isEmpty && path != "/" {
            parts.path = path.hasSuffix("/") ? String(path.dropLast()) : path
        }
        return parts.string ?? url.absoluteString
    }
}

enum ProviderKind: String, Codable, CaseIterable, Identifiable {
    case xtream, m3u
    var id: String { rawValue }
    var title: String { self == .xtream ? "Xtream Codes" : "M3U Playlist" }
}
struct Provider: Codable, Equatable {
    var server = ""
    var username = ""
    var password = ""
    var name = ""
    var kind: ProviderKind = .xtream
    var epgURL = ""
    /// Native playback and catalog requests always use the user's provider
    /// directly. The HTTPS gateway is an optional account feature, never a
    /// prerequisite for an HTTP provider.
    var requiresGateway: Bool { false }
    var usesHTTP: Bool { (try? baseURL().scheme?.lowercased()) == "http" }
    func baseURL() throws -> URL {
        let url = try Self.validURL(server)
        guard kind == .m3u || (url.query == nil && !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !password.isEmpty)
        else { throw AppFailure("Enter the server URL, username and password. Use the server address, not a player_api.php login link.") }
        return url
    }
    static func validURL(_ value: String) throws -> URL {
        var raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        // Providers are plain HTTP. A host:port without a scheme stays http
        // and keeps its port; an https URL the user typed is left alone.
        if raw.hasPrefix("//") { raw = "http:" + raw }
        else if !raw.isEmpty && raw.range(of: "^[A-Za-z][A-Za-z0-9+.-]*://", options: .regularExpression) == nil {
            raw = "http://" + raw
        }
        guard let url = URL(string: raw),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.fragment == nil,
              url.port.map({ (1...65535).contains($0) }) ?? true else {
            throw AppFailure("Enter a valid http:// or https:// URL, including the port if required.")
        }
        return url
    }
    func apiURL(action: String, category: String? = nil) throws -> URL {
        guard kind == .xtream else { throw AppFailure("This feature requires an Xtream Codes provider.") }
        var parts = URLComponents(url: try baseURL().appendingPathComponent("player_api.php"), resolvingAgainstBaseURL: false)!
        parts.queryItems = [URLQueryItem(name: "username", value: username), URLQueryItem(name: "password", value: password)]
        if !action.isEmpty { parts.queryItems?.append(URLQueryItem(name: "action", value: action)) }
        if let category { parts.queryItems?.append(URLQueryItem(name: "category_id", value: category)) }
        guard let url = parts.url else { throw AppFailure("Invalid provider URL.") }
        return url
    }
    func streamURL(item: CatalogItem) throws -> URL {
        if let url = item.playbackURL { return url }
        guard kind == .xtream else { throw AppFailure("Refresh the playlist to reopen this stream.") }
        let folder = item.kind == .movies ? "movie" : "live"
        var parts = URLComponents(url: try baseURL(), resolvingAgainstBaseURL: false)!
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/%?#"))
        let components = [folder, username, password, "\(item.id).\(item.fileExtension)"]
        parts.percentEncodedPath = parts.percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        parts.percentEncodedPath = "/" + ([parts.percentEncodedPath].filter { !$0.isEmpty } + components.map { $0.addingPercentEncoding(withAllowedCharacters: allowed)! }).joined(separator: "/")
        guard let url = parts.url else { throw AppFailure("Invalid stream URL.") }
        return url
    }
}

struct AppFailure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

enum LibraryKind: String, CaseIterable, Identifiable {
    case live, movies
    var id: String { rawValue }
    var title: String { self == .live ? "Live TV" : "Movies" }
    var symbol: String { self == .live ? "tv" : "film" }
    var categoryAction: String { self == .live ? "get_live_categories" : "get_vod_categories" }
    var streamAction: String { self == .live ? "get_live_streams" : "get_vod_streams" }
}

struct CatalogCategory: Identifiable, Equatable {
    let id: String
    let name: String
}
struct CatalogItem: Identifiable, Equatable {
    let id: String
    let name: String
    let kind: LibraryKind
    let fileExtension: String
    let poster: URL?
    var playbackURL: URL? = nil
    var categoryID: String = ""
    var number: String = "" // Channel number (Xtream `num`); empty for M3U playlists.
    /// Provider `added` / `last_modified` unix time. Zero when the provider omits it.
    var added: Int = 0
    /// Normalized 0–10 score from `rating` or `rating_5based`.
    var rating: Double = 0
    /// Four-digit release year when the provider sends one.
    var year: String = ""
    /// Owning provider in combined-library mode. Nil means the currently
    /// selected provider (separate mode, and all pre-combined data).
    var providerID: UUID? = nil
    /// Sample entries belong to the local review/demo experience and should
    /// never be added to a user's playback history or progress records.
    var isDemo: Bool = false
    /// Collision-free identity for ForEach, pins and favorites in combined
    /// mode. Identical to `id` in separate mode.
    var scopedID: String { Self.namespaced(providerID: providerID, id: id) }
    static func namespaced(providerID: UUID?, id: String) -> String {
        guard let providerID else { return id }
        return providerID.uuidString + ":" + id
    }
    static func splitNamespaced(_ value: String) -> (UUID, String)? {
        let parts = value.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2, let uuid = UUID(uuidString: parts[0]) else { return nil }
        return (uuid, parts[1])
    }
    static func parse(_ row: [String: Any], kind: LibraryKind) -> CatalogItem? {
        let id = row["stream_id"].map { String(describing: $0) } ?? ""
        guard !id.isEmpty, id.allSatisfy(\.isNumber) else { return nil }
        let ext = (row["container_extension"] as? String ?? (kind == .movies ? "mp4" : "ts")).lowercased()
        let allowed = ["mp4", "mkv", "avi", "mov", "m4v", "webm", "ts", "m3u8"]
        let image = (row["stream_icon"] as? String).flatMap(URL.init(string:))
        return CatalogItem(id: id, name: row["name"] as? String ?? "Untitled", kind: kind,
                           fileExtension: allowed.contains(ext) ? ext : "mp4",
                           poster: ["https", "http"].contains(image?.scheme ?? "") ? image : nil,
                           categoryID: row["category_id"].map { String(describing: $0) } ?? "",
                           number: row["num"].map { String(describing: $0) } ?? "",
                           added: ProviderFields.added(from: row),
                           rating: ProviderFields.rating(from: row),
                           year: ProviderFields.year(from: row))
    }
}

struct ProviderProfile: Codable, Identifiable, Equatable {
    var id = UUID()
    var provider: Provider
}
struct ProviderVault: Codable, Equatable {
    var profiles: [ProviderProfile] = []
    var selectedID: UUID?
}

struct AccountUser: Codable {
    let id: String
    let email: String?
    let user_metadata: Metadata?
    struct Metadata: Codable { let rigatoni_gateway_url: String? }
}
struct AuthSession: Codable {
    let access_token: String
    let refresh_token: String
    let expires_in: Double?
    var expires_at: Double?
    let user: AccountUser
    var needsRefresh: Bool { (expires_at ?? 0) < Date().timeIntervalSince1970 + 90 }
}

// Account tokens only. Provider logins use ProviderKeychain (or the account vault when signed in).
enum SessionKeychain {
    private static let service = "com.acasso01.rigatonistream.auth"
    private static let account = "supabase-session"
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }
    static func read() throws -> AuthSession? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let code = SecItemCopyMatching(request as CFDictionary, &result)
        if code == errSecItemNotFound { return nil }
        guard code == errSecSuccess, let data = result as? Data else { throw AppFailure("Your saved sign-in could not be read. Sign in again.") }
        return try JSONDecoder().decode(AuthSession.self, from: data)
    }
    static func write(_ session: AuthSession) throws {
        let data = try JSONEncoder().encode(session)
        // Tokens include user metadata; no provider login is present in this payload.
        let code = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if code == errSecItemNotFound {
            var request = query
            request[kSecValueData as String] = data
            request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            guard SecItemAdd(request as CFDictionary, nil) == errSecSuccess else { throw AppFailure("Could not save your sign-in securely.") }
        } else if code != errSecSuccess { throw AppFailure("Could not update your saved sign-in.") }
    }
    static func clear() { SecItemDelete(query as CFDictionary) }
}

// Multi-profile vault storage (ui-polish). ProviderKeychain itself is defined
// in LocalProviders.swift, where it stores the LocalProviderVault record;
// this extension only adds the ProviderVault record on a separate service,
// so the two stores never share a Keychain item. The `service:` parameter
// deliberately takes no default value: the no-argument read()/clear()
// spellings belong to the LocalProviderVault API in LocalProviders.swift,
// and a default here would make those calls ambiguous.
extension ProviderKeychain {
    static let vaultService = "com.acasso01.antstreams.local-providers"
    private static func vaultQuery(service: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: "profiles"]
    }
    static func read(service: String) throws -> ProviderVault {
        var request = vaultQuery(service: service)
        request[kSecReturnData as String] = true; request[kSecMatchLimit as String] = kSecMatchLimitOne
        var value: CFTypeRef?
        let code = SecItemCopyMatching(request as CFDictionary, &value)
        if code == errSecItemNotFound { return ProviderVault() }
        guard code == errSecSuccess, let data = value as? Data else { throw AppFailure("Unlock this device and retry loading your saved providers.") }
        do { return try JSONDecoder().decode(ProviderVault.self, from: data) }
        catch { throw AppFailure("Saved providers could not be read. Your Keychain data has not been overwritten.") }
    }
    static func write(_ vault: ProviderVault, service: String) throws {
        let data = try JSONEncoder().encode(vault)
        let query = vaultQuery(service: service)
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var entry = query; entry[kSecValueData as String] = data
            entry[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            guard SecItemAdd(entry as CFDictionary, nil) == errSecSuccess else { throw AppFailure("Could not save providers securely in Keychain.") }
        } else if status != errSecSuccess { throw AppFailure("Could not update providers in Keychain.") }
    }
    static func clear(service: String) throws {
        let code = SecItemDelete(vaultQuery(service: service) as CFDictionary)
        guard code == errSecSuccess || code == errSecItemNotFound else { throw AppFailure("Could not delete saved providers.") }
    }
}

/// Library scope: per-provider libraries (default, today's behavior) or one
/// merged library across every saved provider profile.
enum LibraryMode: String, CaseIterable, Identifiable {
    case separate, combined
    var id: String { rawValue }
    var title: String { self == .separate ? "Separate providers" : "Combined library" }
    var blurb: String {
        switch self {
        case .separate: return "Each provider keeps its own guide, pins and favorites. Switch providers to change libraries."
        case .combined: return "Merges every saved provider into one guide. Channels stay tied to their own provider for playback."
        }
    }
}

@MainActor
final class AccountAPI {
    private let root = URL(string: "https://edjejdftwjiasfhpffmc.supabase.co")!
    private let publicKey = "sb_publishable_w3-KHDqTcBEsLTRNwdRpgg_U9xugdH2"
    private(set) var session: AuthSession?
    private let http: URLSession
    init(http: URLSession? = nil) {
        if let http { self.http = http; return }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 60
        self.http = URLSession(configuration: config)
    }
    private func send(path: String, method: String = "GET", body: [String: Any]? = nil, authenticated: Bool = true) async throws -> Data {
        if authenticated { try await refreshIfNeeded() }
        var request = URLRequest(url: root.appendingPathComponent(path.components(separatedBy: "?")[0]))
        if let query = path.split(separator: "?", maxSplits: 1).last, path.contains("?") {
            var parts = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
            parts.percentEncodedQuery = String(query); request.url = parts.url
        }
        request.httpMethod = method
        request.setValue(publicKey, forHTTPHeaderField: "apikey")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if authenticated {
            guard let session else { throw AppFailure("Sign in to sync provider settings with your Ant Streams account. Direct providers work without an account.") }
            request.setValue("Bearer \(session.access_token)", forHTTPHeaderField: "Authorization")
        }
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
        let data: Data, response: URLResponse
        do { (data, response) = try await http.data(for: request) }
        catch { throw AppFailure("Could not reach your account. Check your connection and retry.") }
        guard let response = response as? HTTPURLResponse else {
            throw AppFailure("Your account request could not be completed. Check your connection and retry.")
        }
        guard (200..<300).contains(response.statusCode) else {
            if response.statusCode == 401 { throw AppFailure("Your sign-in was rejected or expired. Sign in again.") }
            if response.statusCode == 429 {
                throw AppFailure("Too many account emails were requested. Check your inbox for the first confirmation email, then wait a minute before trying again.")
            }
            throw AppFailure("Account request failed. Check your sign-in details or retry shortly.")
        }
        return data
    }
    private func accept(_ data: Data) throws {
        var next = try JSONDecoder().decode(AuthSession.self, from: data)
        if next.expires_at == nil { next.expires_at = Date().timeIntervalSince1970 + (next.expires_in ?? 3600) }
        try SessionKeychain.write(next); session = next
    }
    func restore() async throws -> Bool {
        session = try SessionKeychain.read()
        guard session != nil else { return false }
        try await refreshIfNeeded()
        return true
    }
    private func refreshIfNeeded() async throws {
        guard let current = session, current.needsRefresh else { return }
        let data = try await send(path: "auth/v1/token?grant_type=refresh_token", method: "POST", body: ["refresh_token": current.refresh_token], authenticated: false)
        try accept(data)
    }
    func signIn(email: String, password: String) async throws {
        try accept(await send(path: "auth/v1/token?grant_type=password", method: "POST", body: ["email": email, "password": password], authenticated: false))
    }
    func signUp(email: String, password: String) async throws -> Bool {
        let data = try await send(path: "auth/v1/signup", method: "POST", body: ["email": email, "password": password], authenticated: false)
        if (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["access_token"] != nil { try accept(data); return true }
        return false
    }
    func recover(email: String) async throws {
        _ = try await send(path: "auth/v1/recover", method: "POST", body: ["email": email], authenticated: false)
    }
    func accessToken() async throws -> String {
        try await refreshIfNeeded()
        guard let session else { throw AppFailure(GatewayAccess.signInMessage) }
        return session.access_token
    }
    func signOut() async {
        _ = try? await send(path: "auth/v1/logout", method: "POST")
        session = nil; SessionKeychain.clear()
    }
    func deleteAccount() async throws {
        let data = try await send(path: "functions/v1/delete-account", method: "POST")
        let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard result?["deleted"] as? Bool == true else { throw AppFailure("Account deletion was not confirmed. Please retry.") }
        session = nil
        SessionKeychain.clear()
    }
    func loadSettings() async throws -> (provider: Provider, gateway: String, name: String) {
        let user = try JSONDecoder().decode(AccountUser.self, from: await send(path: "auth/v1/user"))
        let data = try await send(path: "functions/v1/provider-vault")
        let row = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        let provider = Provider(server: row["server_url"] as? String ?? "", username: row["username"] as? String ?? "", password: row["password"] as? String ?? "")
        return (provider, user.user_metadata?.rigatoni_gateway_url ?? "", row["label"] as? String ?? "")
    }
    func save(provider: Provider, gateway: String, name: String = "") async throws {
        let url = try provider.baseURL()
        let origin = try Self.gatewayOrigin(gateway)
        var body: [String: Any] = ["server_url": ProviderHTTP.canonicalServer(url), "username": provider.username, "password": provider.password]
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if !label.isEmpty { body["label"] = String(label.prefix(60)) }
        let data = try await send(path: "functions/v1/provider-vault", method: "POST", body: body)
        let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard result?["saved"] as? Bool == true else { throw AppFailure("The vault did not confirm saving your provider.") }
        do { _ = try await send(path: "auth/v1/user", method: "PUT", body: ["data": ["rigatoni_gateway_url": origin.isEmpty ? NSNull() : origin as Any]]) }
        catch { throw AppFailure("Provider saved, but the gateway preference could not be saved. Retry Save settings.") }
    }
    nonisolated static func gatewayOrigin(_ value: String) throws -> String {
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "" }
        guard let parts = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
              parts.scheme == "https", parts.host?.hasSuffix(".ts.net") == true,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              ["", "/"].contains(parts.path) else { throw AppFailure("Enter an HTTPS Tailscale gateway URL, or leave it blank. Native playback connects directly to your provider.") }
        var origin = parts; origin.path = ""
        return origin.string ?? ""
    }
    func deleteSettings() async throws {
        let data = try await send(path: "functions/v1/provider-vault", method: "DELETE")
        let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard result?["deleted"] as? Bool == true else { throw AppFailure("The vault did not confirm deletion.") }
        do { _ = try await send(path: "auth/v1/user", method: "PUT", body: ["data": ["rigatoni_gateway_url": NSNull()]]) }
        catch { throw AppFailure("Provider deleted. The gateway preference could not be cleared; retry deletion.") }
    }
}

@MainActor final class AppModel: ObservableObject {
    @Published var librarySyncStatus = ""
    enum ProviderSource: String { case profiles, local, account }
    static let providerSourceKey = "ant-active-provider-source"
    private var providerSource: ProviderSource? {
        get { UserDefaults.standard.string(forKey: Self.providerSourceKey).flatMap(ProviderSource.init(rawValue:)) }
        set { UserDefaults.standard.set(newValue?.rawValue, forKey: Self.providerSourceKey) }
    }
    @Published var starting = true
    @Published var busy = false
    @Published var notice = ""
    @Published var signedIn = false
    @Published private(set) var vault = ProviderVault()
    @Published var provider = Provider()
    @Published var providerName = ""
    @Published var gateway = ""
    @Published var settingsVisible = false
    @Published var libraryRevision = 0
    @Published var localProviders: [LocalProvider] = []
    @Published var activeLocalID: String?
    @Published var preferences = LibraryPreferences()
    let account: AccountAPI
    let catalog = SessionCatalog()

    init(account: AccountAPI? = nil) { self.account = account ?? AccountAPI() }
    private var restored = false
    private var warmup: Task<Void, Never>?
    var gatewayConnection: [String: Any]?
    var gatewayConnectTask: Task<[String: Any], Error>?
    var gatewayMovieCatalog: [String: Any]?
    var gatewayMedia: [LibraryKind: [String: String]] = [:]
    /// Saved profiles with a usable base URL. Used for the combined library.
    var combinedProfiles: [ProviderProfile] {
        vault.profiles.filter { (try? $0.provider.baseURL()) != nil }
    }
    var libraryMode: LibraryMode {
        get { LibraryMode(rawValue: UserDefaults.standard.string(forKey: "ant-library-mode") ?? "") ?? .separate }
        set { setLibraryMode(newValue) }
    }
    var providerReady: Bool {
        if libraryMode == .combined { return !combinedProfiles.isEmpty }
        return (try? provider.baseURL()) != nil
    }
    /// True until a provider is saved on device or an account session exists.
    var needsProviderSetup: Bool { !signedIn && !providerReady }
    /// Signed-in favorites stay on the account id. Otherwise each device provider has its own scope.
    var libraryAccountID: String? {
        if let id = account.session?.user.id { return id }
        if let activeLocalID { return "device-\(activeLocalID)" }
        if providerReady { return "device" }
        return nil
    }
    var preferenceKey: String? {
        if libraryMode == .combined { return "ant-combined-library-v1" }
        if providerSource == .profiles, let selected = vault.selectedID { return "ant-provider-" + selected.uuidString + "-library-v1" }
        // Device-local / account provider with no vault profile: scope by
        // account id and provider host, as before.
        guard let id = libraryAccountID, let host = try? provider.baseURL().host else { return nil }
        return CategoryPins.key(accountID: id, host: host) + "-library-v1"
    }
    var pinKey: String? {
        if libraryMode == .combined { return "ant-combined-library-v1-pins" }
        if providerSource == .profiles, let selected = vault.selectedID { return "ant-provider-" + selected.uuidString + "-pins" }
        guard let id = libraryAccountID, let host = try? provider.baseURL().host else { return nil }
        return CategoryPins.key(accountID: id, host: host)
    }
    /// The provider that owns an item: its tagged profile in combined mode,
    /// otherwise the currently selected provider.
    func provider(for item: CatalogItem) -> Provider {
        if libraryMode == .combined, let pid = item.providerID,
           let profile = vault.profiles.first(where: { $0.id == pid }) { return profile.provider }
        return provider
    }
    /// EPG cache scope, namespaced per owning provider in combined mode so
    /// identical stream IDs on two providers never share guide data.
    func epgScope(for item: CatalogItem) -> String {
        var scope = (preferenceKey ?? "ant") + "-\(libraryRevision)"
        if libraryMode == .combined, let pid = item.providerID { scope += "-" + pid.uuidString }
        return scope
    }
    func setLibraryMode(_ mode: LibraryMode) {
        guard mode != libraryMode else { return }
        UserDefaults.standard.set(mode.rawValue, forKey: "ant-library-mode")
        resetCatalog()
        if providerReady { preload() }
    }
    func savePreferences(invalidateVisibilitySearch: Bool = false) {
        preferences.write(key: preferenceKey)
        if invalidateVisibilitySearch { catalog.invalidateVisibilitySearch() }
        libraryRevision += 1
    }
    func saveProgress(id: String, seconds: Double, duration: Double) {
        guard preferenceKey != nil, seconds.isFinite, duration.isFinite, seconds >= 10, duration > 0 else { return }
        if seconds >= duration - 20 { preferences.progress[id] = nil }
        else { preferences.progress[id] = MovieProgress(seconds: seconds, duration: duration, updated: Date().timeIntervalSince1970) }
        if preferences.progress.count > 500, let oldest = preferences.progress.min(by: { $0.value.updated < $1.value.updated })?.key { preferences.progress[oldest] = nil }
        preferences.write(key: preferenceKey)
    }
    func resetCatalog() {
        warmup?.cancel()
        EPGCache.shared.reset(); PlaylistStore.shared.reset()
        #if os(tvOS)
        TVFavorites.reset()
        #endif
        catalog.reset()
        preferences = LibraryPreferences.read(key: preferenceKey)
        // A catalog reset follows a provider change, so gateway state for the
        // old provider must not survive it.
        gatewayConnectTask?.cancel(); gatewayConnectTask = nil; gatewayConnection = nil
        gatewayMovieCatalog = nil; gatewayMedia = [:]
        libraryRevision += 1
    }
    func resetGateway() {
        EPGCache.shared.reset()
        PlaylistStore.shared.reset()
        #if os(tvOS)
        TVFavorites.reset()
        #endif
        catalog.reset()
        preferences = LibraryPreferences.read(key: preferenceKey)
        gatewayConnectTask?.cancel(); gatewayConnectTask = nil; gatewayConnection = nil
        gatewayMovieCatalog = nil; gatewayMedia = [:]
    }
    func restore() async {
        guard !restored else { return }
        defer { starting = false }
        // Multi-profile vault first: it carries kind/epgURL and feeds the
        // combined library.
        do {
            vault = try ProviderKeychain.read(service: ProviderKeychain.vaultService)
            restored = true
        } catch { notice = error.localizedDescription }
        // Device-local providers and the account session.
        do {
            let store = try ProviderKeychain.read()
            localProviders = store.providers
        } catch { notice = error.localizedDescription }
        do {
            signedIn = try await account.restore()
            if signedIn { try await reloadSettings() }
            else { activateDeviceProvider(); resetCatalog(); if providerReady { preload() } }
        } catch {
            notice = error.localizedDescription
            if !providerReady { activateDeviceProvider() }
            resetGateway()
            settingsVisible = signedIn && !providerReady
        }
    }
    func reloadSettings(preferAccount: Bool = false) async throws {
        // An account session and two device stores may coexist. Reload the
        // source the user explicitly chose, rather than letting startup order
        // replace it with an older record from a different store.
        if !preferAccount {
            if providerSource == .profiles, let profile = selectedProfile {
                applyProfile(profile)
                resetCatalog(); if providerReady { preload() }
                notice = "Provider loaded from this device."
                return
            }
            if providerSource == .local, activateLocalProvider() {
                resetCatalog(); if providerReady { preload() }
                notice = "Provider loaded from this device."
                return
            }
        }
        if account.session != nil {
            let result = try await account.loadSettings()
            let vaultReady = (try? result.provider.baseURL()) != nil
            if vaultReady {
                provider = result.provider
                gateway = result.gateway
                providerName = result.name
                activeLocalID = nil
                providerSource = .account
            } else if !providerReady {
                activateDeviceProvider()
            }
            resetGateway(); libraryRevision += 1
            if vaultReady { notice = "Provider settings loaded from your account." }
            else if providerReady { notice = "No provider in your account. Using the provider saved on this device." }
            else { notice = "Save your provider to start watching." }
            settingsVisible = !providerReady
        } else {
            activateDeviceProvider()
            resetGateway(); libraryRevision += 1
            notice = providerReady ? "Provider loaded from this device." : "Save your provider to start watching."
            settingsVisible = !providerReady
        }
    }
    func saveSettings() async {
        guard !busy else { return }
        busy = true; defer { busy = false }
        do {
            if providerSource == .profiles, let profile = selectedProfile {
                var value = provider
                let label = providerName.trimmingCharacters(in: .whitespacesAndNewlines)
                value.name = label.isEmpty ? profile.provider.name : label
                _ = try value.baseURL()
                if !value.epgURL.isEmpty { _ = try Provider.validURL(value.epgURL) }
                var next = vault
                let index = next.profiles.firstIndex { $0.id == profile.id }!
                next.profiles[index].provider = value
                next.selectedID = profile.id
                try ProviderKeychain.write(next, service: ProviderKeychain.vaultService)
                vault = next
                applyProfile(next.profiles[index])
                resetCatalog(); if providerReady { preload() }
                notice = "Provider saved on this device."
            } else if account.session != nil, providerSource != .local {
                try await account.save(provider: provider, gateway: gateway, name: providerName)
                providerSource = .account
                gateway = try AccountAPI.gatewayOrigin(gateway)
                if let id = activeLocalID {
                    let record = try LocalProvider.make(id: id, name: providerName, provider: provider, gateway: gateway)
                    try storeLocal(record, makeActive: true)
                    applyLocal(record)
                }
                resetGateway(); libraryRevision += 1
                notice = "Settings saved securely. Playback connects directly to your provider."
            } else {
                let record = try LocalProvider.make(id: activeLocalID ?? UUID().uuidString, name: providerName, provider: provider, gateway: gateway)
                try storeLocal(record, makeActive: true)
                applyLocal(record)
                resetGateway(); libraryRevision += 1
                notice = localSaveNotice(for: provider)
            }
        } catch { notice = error.localizedDescription }
    }
    func deleteSettings() async {
        guard !busy else { return }
        if providerSource == .profiles, let profile = selectedProfile {
            do { try deleteProvider(profile.id) } catch { notice = error.localizedDescription }
            return
        }
        busy = true; defer { busy = false }
        do {
            if account.session != nil, providerSource != .local {
                try await account.deleteSettings()
                provider = Provider(); providerName = ""; gateway = ""
                activeLocalID = nil
                resetGateway(); libraryRevision += 1
                notice = "Saved provider deleted."
            } else if let id = activeLocalID {
                await removeLocalProvider(id)
            } else {
                notice = "No provider is saved on this device."
            }
        } catch { notice = error.localizedDescription }
    }
    func deleteAccount() async {
        guard !busy, account.session != nil else { return }
        busy = true; defer { busy = false }
        let scope = catalogCacheScope
        let preferencesKey = preferenceKey
        do {
            try await account.deleteAccount()
            warmup?.cancel()
            await PersistentCatalogIndex.shared.clear(scope: scope)
            if let preferencesKey { UserDefaults.standard.removeObject(forKey: preferencesKey) }
            signedIn = false
            provider = Provider(); providerName = ""; gateway = ""; activeLocalID = nil
            activateDeviceProvider()
            resetGateway(); libraryRevision += 1
            notice = "Your Ant Streams account has been permanently deleted."
        } catch { notice = "Account deletion failed. Please try again. " + error.localizedDescription }
    }
    func signOut() async {
        busy = true; defer { busy = false }
        // Drop the in-memory account provider first. A provider saved only on
        // this device is restored afterwards and is not deleted.
        signedIn = false
        provider = Provider(); providerName = ""; gateway = ""; activeLocalID = nil
        await account.signOut()
        activateDeviceProvider()
        resetGateway(); libraryRevision += 1; settingsVisible = false
        notice = providerReady ? "Signed out. Using the provider saved on this device." : "Signed out."
    }

    @discardableResult
    func addLocalProvider(name: String, provider: Provider, gateway: String) async -> Bool {
        busy = true; defer { busy = false }
        do {
            let record = try LocalProvider.make(id: UUID().uuidString, name: name, provider: provider, gateway: gateway)
            let becomesActive = account.session == nil
            try storeLocal(record, makeActive: becomesActive)
            if becomesActive {
                applyLocal(record)
                resetGateway(); libraryRevision += 1
                notice = localSaveNotice(for: provider)
            } else {
                notice = "Provider saved on this device. It is used after you sign out."
            }
            return true
        } catch {
            notice = error.localizedDescription
            return false
        }
    }

    func useLocalProvider(_ id: String) {
        guard account.session == nil else {
            notice = "Sign out to switch to a provider saved only on this device."
            return
        }
        guard let record = localProviders.first(where: { $0.id == id }) else { return }
        do {
            try storeLocal(record, makeActive: true)
            applyLocal(record)
            resetGateway(); libraryRevision += 1
            notice = "Using \(record.displayName)."
        } catch { notice = error.localizedDescription }
    }

    func removeLocalProvider(_ id: String) async {
        let wasBusy = busy
        if !wasBusy { busy = true }
        defer { if !wasBusy { busy = false } }
        do {
            var store = try ProviderKeychain.read()
            store.providers.removeAll { $0.id == id }
            if store.activeID == id { store.activeID = store.providers.first?.id }
            if store.providers.isEmpty {
                ProviderKeychain.clear()
                localProviders = []
            } else {
                try ProviderKeychain.write(store)
                localProviders = store.providers
            }
            if (account.session == nil || providerSource == .local), activeLocalID == id {
                if let nextID = store.activeID, let next = store.providers.first(where: { $0.id == nextID }) {
                    applyLocal(next)
                } else {
                    provider = Provider(); providerName = ""; gateway = ""; activeLocalID = nil
                    providerSource = nil
                    activateDeviceProvider()
                }
                resetGateway(); libraryRevision += 1
            }
            notice = "Provider removed from this device."
        } catch { notice = error.localizedDescription }
    }

    private func localSaveNotice(for provider: Provider) -> String {
        "Provider saved on this device. No account required."
    }

    private var selectedProfile: ProviderProfile? {
        vault.profiles.first(where: { $0.id == vault.selectedID }) ?? vault.profiles.first
    }

    private func applyProfile(_ profile: ProviderProfile) {
        provider = profile.provider
        providerName = profile.provider.name
        gateway = ""
        activeLocalID = nil
        providerSource = .profiles
    }

    /// Fall back only if the explicitly selected source has no usable entry.
    private func activateDeviceProvider() {
        if providerSource == .local, activateLocalProvider() { return }
        if let profile = selectedProfile, (try? profile.provider.baseURL()) != nil {
            vault.selectedID = profile.id
            applyProfile(profile)
            return
        }
        _ = activateLocalProvider()
    }

    @discardableResult
    private func activateLocalProvider() -> Bool {
        let store = (try? ProviderKeychain.read()) ?? LocalProviderVault()
        localProviders = store.providers
        guard let record = store.providers.first(where: { $0.id == store.activeID }) ?? store.providers.first else {
            activeLocalID = nil
            return false
        }
        if store.activeID != record.id {
            var fixed = store
            fixed.activeID = record.id
            try? ProviderKeychain.write(fixed)
        }
        applyLocal(record)
        return true
    }

    private func applyLocal(_ record: LocalProvider) {
        provider = Provider(server: record.server, username: record.username, password: record.password, name: record.name)
        providerName = record.name
        gateway = record.gateway
        activeLocalID = record.id
        providerSource = .local
    }

    private func storeLocal(_ record: LocalProvider, makeActive: Bool) throws {
        var store = try ProviderKeychain.read()
        if let index = store.providers.firstIndex(where: { $0.id == record.id }) {
            store.providers[index] = record
        } else {
            guard store.providers.count < LocalProviderVault.limit else {
                throw AppFailure("You can save up to \(LocalProviderVault.limit) providers on this device.")
            }
            store.providers.append(record)
        }
        if makeActive || store.activeID == nil { store.activeID = record.id }
        try ProviderKeychain.write(store)
        localProviders = store.providers
        if makeActive { activeLocalID = record.id }
    }
    func saveProvider(_ value: Provider, editing id: UUID?) async throws {
        guard restored else { throw AppFailure("Retry loading your saved providers before making changes.") }
        guard !busy else { throw AppFailure("Wait for the current provider operation to finish.") }
        busy = true; defer { busy = false }
        guard !value.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw AppFailure("Enter a provider name.") }
        _ = try value.baseURL()
        if !value.epgURL.isEmpty { _ = try Provider.validURL(value.epgURL) }
        try await ProviderAuthentication.validate(value)
        try Task.checkCancellation()
        var next = vault
        if let id, let index = next.profiles.firstIndex(where: { $0.id == id }) { next.profiles[index].provider = value; next.selectedID = id }
        else {
            guard next.profiles.count < 20 else { throw AppFailure("You can save up to 20 providers.") }
            let entry = ProviderProfile(provider: value); next.profiles.append(entry); next.selectedID = entry.id
        }
        try ProviderKeychain.write(next, service: ProviderKeychain.vaultService)
        vault = next; applyProfile(next.profiles.first { $0.id == next.selectedID }!); restored = true
        resetCatalog(); preload(); notice = "Provider saved securely on this device."
    }
    func selectProvider(_ id: UUID) throws {
        guard !busy, let selected = vault.profiles.first(where: { $0.id == id }) else { return }
        var next = vault; next.selectedID = id
        try ProviderKeychain.write(next, service: ProviderKeychain.vaultService)
        vault = next; applyProfile(selected); resetCatalog(); preload(); notice = ""
    }
    func deleteProvider(_ id: UUID) throws {
        guard !busy else { return }
        var next = vault; next.profiles.removeAll { $0.id == id }
        if next.selectedID == id { next.selectedID = next.profiles.first?.id }
        if next.profiles.isEmpty {
            try ProviderKeychain.clear(service: ProviderKeychain.vaultService)
            for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("ant-combined-library-v1") {
                UserDefaults.standard.removeObject(forKey: key)
            }
        } else { try ProviderKeychain.write(next, service: ProviderKeychain.vaultService) }
        let switched = next.selectedID != vault.selectedID
        vault = next
        let prefix = "ant-provider-" + id.uuidString
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix(prefix) { UserDefaults.standard.removeObject(forKey: key) }
        if providerSource == .profiles, switched || next.profiles.isEmpty {
            if let profile = next.profiles.first(where: { $0.id == next.selectedID }) { applyProfile(profile) }
            else {
                provider = Provider(); providerName = ""; activeLocalID = nil; providerSource = nil
                activateDeviceProvider()
            }
            resetCatalog(); if providerReady { preload() }
        }
        notice = "Provider deleted from this device."
    }
    func refreshProvider() {
        resetCatalog(); if providerReady { preload() }
    }
    func refreshLibrary() {
        let scope = catalogCacheScope
        resetCatalog()
        warmup = Task { @MainActor in
            await PersistentCatalogIndex.shared.clear(scope: scope)
            guard !Task.isCancelled, providerReady else { return }
            await synchronizeLibrary()
        }
    }
    private func synchronizeLibrary() async {
        guard libraryMode == .separate, providerReady else { return }
        let scope = catalogCacheScope
        var successful = true
        defer { librarySyncStatus = "" }
        for kind in LibraryKind.allCases {
            guard !Task.isCancelled else { return }
            librarySyncStatus = "Synchronizing \(kind.title)…"
            do {
                let result = try await catalog.loadAll(kind: kind, model: self)
                if !result.notice.isEmpty { successful = false }
            } catch { successful = false }
        }
        guard !Task.isCancelled else { return }
        librarySyncStatus = "Synchronizing TV shows…"
        let series = SeriesStore(model: self)
        _ = await series.loadAllSeries()
        guard !Task.isCancelled, scope == catalogCacheScope else { return }
        if !series.searchNotice.isEmpty || !series.error.isEmpty { successful = false }
        if successful { UserDefaults.standard.set(Date(), forKey: "ant-library-sync-" + scope) }
    }
    private func preload() {
        // Combined mode has no disk snapshot sync; at least warm the merged
        // movie catalog so the first search is not a cold multi-provider load.
        if libraryMode == .combined {
            if providerReady { catalog.prefetchSearchCatalog(model: self) }
            return
        }
        let source = provider; let revision = libraryRevision
        warmup = Task { @MainActor in
            // Warm category indexes only. Content and poster work begins when
            // a section or category is opened, keeping provider startup light.
            for kind in LibraryKind.allCases {
                guard !Task.isCancelled else { return }
                do {
                    _ = try await catalog.categories(kind: kind, model: self)
                } catch { if !Task.isCancelled, revision == libraryRevision { notice = "Provider saved. Some catalogs could not be loaded; open the section to retry." } }
            }
            if source.kind == .xtream, !Task.isCancelled { _ = try? await DirectCatalog.rows(provider: source, action: "get_series_categories") }
            guard !Task.isCancelled, revision == libraryRevision else { return }
            await synchronizeLibrary()
        }
    }
    func resolve(_ item: CatalogItem) async throws -> CatalogItem {
        let owner = self.provider(for: item)
        guard owner.kind == .m3u else { return item }
        let revision = libraryRevision
        let playlist = try await PlaylistStore.shared.load(owner)
        guard revision == libraryRevision else { throw CancellationError() }
        guard let fresh = playlist.items.first(where: { $0.id == item.id }) else { throw AppFailure("This title is no longer in the playlist.") }
        return fresh
    }
}

extension AppModel {
    private func gatewayRequest(_ url: URL, method: String = "GET") async throws -> [String: Any] {
        let token = try await account.accessToken()
        let data = try await BoundedTransfer(limit: 32 * 1024 * 1024).fetch(url, headers: ["Authorization": "Bearer \(token)"], method: method)
        guard let result = try JSONSerialization.jsonObject(with: data) as? [String: Any], result["error"] == nil else { throw AppFailure("The gateway request failed. Check Tailscale, save provider settings and retry.") }
        return result
    }
    private func connectGateway() async throws -> [String: Any] {
        guard account.session != nil else { throw AppFailure(GatewayAccess.signInMessage) }
        if let gatewayConnection { return gatewayConnection }
        if let gatewayConnectTask { return try await gatewayConnectTask.value }
        guard let origin = URL(string: try AccountAPI.gatewayOrigin(gateway)), !gateway.isEmpty else { throw AppFailure("No gateway is configured. Direct provider playback does not require one.") }
        let next = Task { try await self.gatewayRequest(origin.appendingPathComponent("api/connect"), method: "POST") }
        gatewayConnectTask = next
        defer { gatewayConnectTask = nil }
        let result = try await next.value
        gatewayConnection = result
        gatewayMedia[.live] = result["streams"] as? [String: String] ?? [:]
        return result
    }
    private func movieURL(_ connection: [String: Any]) throws -> URL {
        guard let path = connection["movies_path"] as? String,
              path.range(of: "^/api/movies/[A-Za-z0-9_-]+$", options: .regularExpression) != nil,
              let url = URL(string: try AccountAPI.gatewayOrigin(gateway) + path) else { throw AppFailure("Update the Pi gateway to load movies.") }
        return url
    }
    func gatewayRows(kind: LibraryKind, category: String?) async throws -> [[String: Any]] {
        let connection = try await connectGateway()
        if kind == .live {
            if let category { return (connection["channels"] as? [[String: Any]] ?? []).filter { String(describing: $0["category_id"] ?? "") == category } }
            return connection["categories"] as? [[String: Any]] ?? []
        }
        let base = try movieURL(connection)
        if category == nil {
            if gatewayMovieCatalog == nil { gatewayMovieCatalog = try await gatewayRequest(base) }
            return gatewayMovieCatalog?["categories"] as? [[String: Any]] ?? []
        }
        var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        parts.queryItems = [URLQueryItem(name: "category_id", value: category)]
        let result = try await gatewayRequest(parts.url!)
        gatewayMedia[.movies] = result["streams"] as? [String: String] ?? [:]
        return result["movies"] as? [[String: Any]] ?? []
    }
    func gatewayPlaybackURL(id: String, kind: LibraryKind) throws -> URL {
        guard account.session != nil else { throw AppFailure(GatewayAccess.signInMessage) }
        guard let path = gatewayMedia[kind]?[id],
              path.range(of: "^/media/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$", options: .regularExpression) != nil,
              let url = URL(string: try AccountAPI.gatewayOrigin(gateway) + path) else { throw AppFailure("Reconnect the provider to refresh this stream.") }
        return url
    }
}

// Pinned live categories, persisted per scope in UserDefaults. "All" always
// stays first; pinned categories follow in pin order, then the rest.
// Shared by the iPhone guide and the Apple TV guide.
enum PinnedCategories {
    static func read(key: String?) -> [String] {
        guard let key, let ids = UserDefaults.standard.stringArray(forKey: key + "-pinned-categories") else { return [] }
        return ids
    }
    static func write(_ ids: [String], key: String?) {
        guard let key else { return }
        UserDefaults.standard.set(ids, forKey: key + "-pinned-categories")
    }
    static func toggled(_ id: String, in pins: [String]) -> [String] {
        guard !id.isEmpty else { return pins }
        if pins.contains(id) { return pins.filter { $0 != id } }
        return Array((pins + [id]).suffix(100))
    }
    /// "All" is handled by callers; pinned categories (in pin order) come
    /// first, then every remaining category in its original order.
    static func ordered(_ categories: [CatalogCategory], pins: [String]) -> [CatalogCategory] {
        let byID = Dictionary(categories.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let ids = Set(pins)
        return pins.compactMap { byID[$0] } + categories.filter { !ids.contains($0.id) }
    }
}

// Starred (pinned) live channels, persisted per provider in UserDefaults.
// Shared by the iPhone guide and the Apple TV guide so pins sync across
// devices (same key, same provider scope).
enum PinnedChannels {
    static func read(key: String?) -> Set<String> {
        guard let key, let ids = UserDefaults.standard.stringArray(forKey: key + "-pinned-channels") else { return [] }
        return Set(ids)
    }
    static func write(_ ids: Set<String>, key: String?) {
        guard let key else { return }
        UserDefaults.standard.set(Array(ids), forKey: key + "-pinned-channels")
    }
}
