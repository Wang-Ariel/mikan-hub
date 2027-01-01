using System.Text.Json;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>
/// Regression: GET /api/drop/devices must send <c>?device=</c>. The server (family-hub drop-relay
/// /devices and /items) only reads <c>req.query.device</c>; <c>deviceId</c> is ignored, which made every
/// device come back with isThis=false and let the local machine show up as a send target.
/// </summary>
public sealed class DropDeviceQueryParamTests : IDisposable
{
    private const string SelfId = "dev-win-1234567890abcdef";
    private const string PhoneId = "dev-phone-001122334455";
    private readonly string _tempDir;

    public DropDeviceQueryParamTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-DevQuery-" + Path.GetRandomFileName());
        Directory.CreateDirectory(_tempDir);
    }

    [Fact]
    public async Task GetDevices_SendsDeviceQuery_SelfIsThis_AndNotSelectableAsTarget()
    {
        string? capturedQuery = null;

        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}",
                    new[] { ("Set-Cookie", "oh_session=valid-cookie; Path=/; HttpOnly") });
                return;
            }

            if (req.Method == "GET" && req.Path == "/api/drop/devices")
            {
                capturedQuery = req.PathAndQuery;
                // Mirror the real server: only `device` identifies the caller; `deviceId` is ignored.
                req.Query.TryGetValue("device", out var current);
                current = string.IsNullOrEmpty(current) ? null : current;
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    me = new { id = "user-self", displayName = "我" },
                    currentDeviceId = current,
                    myDevices = new object[]
                    {
                        new { id = SelfId, name = "书房电脑", platform = "windows", online = true, isThis = current == SelfId, lastSeenAt = 100 },
                        new { id = PhoneId, name = "我的手机", platform = "iphone", online = true, isThis = current == PhoneId, lastSeenAt = 200 }
                    },
                    familyDevices = Array.Empty<object>(),
                    familyMembers = Array.Empty<object>()
                }));
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"), allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("我");

        var list = await new DropClient(http).GetDevicesAsync(SelfId);

        // (a) request carries device=<self id>
        Assert.Equal("/api/drop/devices?device=" + SelfId, capturedQuery);
        // (b) the local device is recognised as this device
        Assert.Equal(SelfId, list.ThisDeviceId);
        Assert.True(list.MyDevices.Single(d => d.Id == SelfId).IsThis);
        // (c) the send-target filter removes the local device
        var selectable = TargetSelectionGuard.SelectableOwnDevices(list);
        Assert.DoesNotContain(selectable, d => d.Id == SelfId);
        Assert.Equal(new[] { PhoneId }, selectable.Select(d => d.Id).ToArray());
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, recursive: true); } catch { }
    }
}
