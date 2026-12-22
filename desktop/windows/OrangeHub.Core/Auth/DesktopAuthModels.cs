using System.Text.Json.Serialization;

namespace OrangeHub.Core.Auth;

public sealed record DesktopAuthStartRequest(
    [property: JsonPropertyName("deviceName")] string DeviceName,
    [property: JsonPropertyName("platform")] string Platform,
    [property: JsonPropertyName("codeChallenge")] string CodeChallenge
);

public sealed record DesktopAuthPollRequest(
    [property: JsonPropertyName("pairId")] string PairId,
    [property: JsonPropertyName("codeVerifier")] string CodeVerifier
);

public sealed record DesktopAuthStartResult(
    string PairId,
    Uri FullAuthorizeUri,
    string RawAuthorizeUrl,
    DateTimeOffset ExpiresAt,
    string CodeVerifier
);

public enum AuthPollStatus
{
    Pending,
    Approved,
    Denied,
    Expired
}

public sealed record DesktopAuthPollResult(
    AuthPollStatus Status,
    string? UserDisplayName = null,
    string? Message = null,
    int? RetryAfterMs = null
);
