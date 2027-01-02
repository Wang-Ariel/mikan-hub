using System.Net;
using System.Text.Json;

namespace OrangeHub.Core.Http;

public sealed class ApiException : Exception
{
    public HttpStatusCode StatusCode { get; }
    public string ErrorCode { get; }
    public string? ResponseBody { get; }

    /// <summary>The credentials the failed request was sent with; a 401 only ends the session while they are current.</summary>
    public SessionVersion? RequestSession { get; init; }

    /// <summary>The tray session epoch the failed request was sent with.</summary>
    public long? SessionEpoch => RequestSession?.Epoch;

    public ApiException(HttpStatusCode statusCode, string errorCode, string message, string? responseBody = null)
        : base(message)
    {
        StatusCode = statusCode;
        ErrorCode = errorCode;
        ResponseBody = responseBody;
    }

    public static async Task<ApiException> FromResponseAsync(HttpResponseMessage response, CancellationToken ct = default)
    {
        string? body = null;
        try
        {
            body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            // Ignore read failures when building error details
        }

        string errorCode = ((int)response.StatusCode).ToString();
        string message = $"请求失败 ({(int)response.StatusCode} {response.ReasonPhrase})";

        if (!string.IsNullOrWhiteSpace(body))
        {
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object)
                {
                    if (doc.RootElement.TryGetProperty("error", out var errEl) && errEl.ValueKind == JsonValueKind.String)
                    {
                        errorCode = errEl.GetString() ?? errorCode;
                    }
                    if (doc.RootElement.TryGetProperty("message", out var msgEl) && msgEl.ValueKind == JsonValueKind.String)
                    {
                        var serverMsg = msgEl.GetString();
                        if (!string.IsNullOrWhiteSpace(serverMsg))
                        {
                            message = serverMsg;
                        }
                    }
                }
            }
            catch (JsonException)
            {
                // Keep default message for non-JSON error pages
            }
        }

        return new ApiException(response.StatusCode, errorCode, message, body)
        {
            RequestSession = OrangeHubHttpClient.SessionVersionOf(response.RequestMessage),
        };
    }
}
