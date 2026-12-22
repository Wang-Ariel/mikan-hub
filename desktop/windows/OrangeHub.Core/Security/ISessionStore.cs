using System.Net;
using System.Text.Json.Serialization;

namespace OrangeHub.Core.Security;

public sealed record StoredCookie(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("value")] string Value,
    [property: JsonPropertyName("domain")] string Domain,
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("expiresUtc")] DateTimeOffset? ExpiresUtc,
    [property: JsonPropertyName("secure")] bool Secure,
    [property: JsonPropertyName("httpOnly")] bool HttpOnly
);

public sealed record StoredSession(
    [property: JsonPropertyName("serverUrl")] string ServerUrl,
    [property: JsonPropertyName("cookies")] IReadOnlyList<StoredCookie> Cookies,
    [property: JsonPropertyName("userDisplayName")] string? UserDisplayName,
    [property: JsonPropertyName("savedAtUtc")] DateTimeOffset SavedAtUtc
);

public enum SessionLoadStatus
{
    Loaded,
    NotFound,
    CorruptedOrUnreadable
}

public sealed record SessionLoadResult(
    SessionLoadStatus Status,
    StoredSession? Session,
    string? ErrorMessage = null
);

public interface ISessionStore
{
    StoredSession? Load();
    SessionLoadResult LoadDetailed();
    void Save(StoredSession session);
    void Clear();
}

public static class CookieSnapshotHelper
{
    public static IReadOnlyList<StoredCookie> ExtractCookies(CookieContainer container, Uri baseUri)
    {
        var collection = container.GetCookies(baseUri);
        var list = new List<StoredCookie>(collection.Count);
        foreach (Cookie c in collection)
        {
            if (c.Expired || string.IsNullOrEmpty(c.Name))
            {
                continue;
            }

            DateTimeOffset? expires = c.Expires != DateTime.MinValue
                ? new DateTimeOffset(c.Expires.ToUniversalTime(), TimeSpan.Zero)
                : null;

            list.Add(new StoredCookie(
                Name: c.Name,
                Value: c.Value,
                Domain: string.IsNullOrEmpty(c.Domain) ? baseUri.Host : c.Domain,
                Path: string.IsNullOrEmpty(c.Path) ? "/" : c.Path,
                ExpiresUtc: expires,
                Secure: c.Secure,
                HttpOnly: c.HttpOnly));
        }

        return list;
    }

    public static void ApplyCookies(CookieContainer container, Uri baseUri, IEnumerable<StoredCookie> cookies)
    {
        foreach (var item in cookies)
        {
            if (string.IsNullOrWhiteSpace(item.Name))
            {
                continue;
            }

            if (item.ExpiresUtc.HasValue && item.ExpiresUtc.Value <= DateTimeOffset.UtcNow)
            {
                continue;
            }

            var cookie = new Cookie(item.Name, item.Value, string.IsNullOrEmpty(item.Path) ? "/" : item.Path,
                string.IsNullOrEmpty(item.Domain) ? baseUri.Host : item.Domain)
            {
                Secure = item.Secure,
                HttpOnly = item.HttpOnly
            };
            if (item.ExpiresUtc.HasValue)
            {
                cookie.Expires = item.ExpiresUtc.Value.UtcDateTime;
            }

            container.Add(baseUri, cookie);
        }
    }
}
