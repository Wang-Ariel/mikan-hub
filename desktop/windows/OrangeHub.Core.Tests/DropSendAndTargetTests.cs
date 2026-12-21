using System.Text;
using System.Text.Json;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class DropSendAndTargetTests : IDisposable
{
    private readonly string _tempDir;

    public DropSendAndTargetTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Send-" + Path.GetRandomFileName());
        Directory.CreateDirectory(_tempDir);
    }

    [Fact]
    public async Task RegisterListAndSend_TextFileAndFamilyMemberToUserId_MatchesFrozenContract()
    {
        var recordedJsonPosts = new List<string>();
        string? capturedMultipartBody = null;
        string? capturedRegisterBody = null;

        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}",
                    new[] { ("Set-Cookie", "oh_session=valid-cookie; Path=/; HttpOnly") });
                return;
            }

            // Require session cookie on all /api/drop/* endpoints
            var cookie = req.GetHeader("Cookie") ?? string.Empty;
            if (!cookie.Contains("oh_session=valid-cookie", StringComparison.Ordinal))
            {
                await ctx.WriteJsonAsync(401, "Unauthorized", "{\"error\":\"auth_required\"}");
                return;
            }

            if (req.Method == "POST" && req.Path == "/api/drop/devices/register")
            {
                capturedRegisterBody = req.BodyText;
                await ctx.WriteJsonAsync(201, "Created", JsonSerializer.Serialize(new
                {
                    device = new
                    {
                        id = "dev-win-1234567890abcdef",
                        name = "书房电脑",
                        platform = "windows",
                        online = true,
                        isThis = true,
                        lastSeenAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                    }
                }));
                return;
            }

            if (req.Method == "GET" && req.Path == "/api/drop/devices")
            {
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    me = new { id = "user-self", displayName = "我" },
                    thisDeviceId = "dev-win-1234567890abcdef",
                    myDevices = new object[]
                    {
                        new { id = "dev-win-1234567890abcdef", name = "书房电脑", platform = "windows", online = true, isThis = true, lastSeenAt = 100 },
                        new { id = "dev-phone-001122334455", name = "我的手机", platform = "iphone", online = true, isThis = false, lastSeenAt = 200, userId = "user-self" }
                    },
                    familyDevices = new object[]
                    {
                        new { id = "dev-mom-aabbccddeeff0011", name = "妈妈手机", platform = "android", online = true, lastSeenAt = 300, userId = "user-mom", userName = "妈妈" }
                    },
                    familyMembers = new object[]
                    {
                        new { userId = "user-mom", displayName = "妈妈", hasOnlineDevice = true },
                        new { userId = "user-dad", displayName = "爸爸", hasOnlineDevice = false }
                    }
                }));
                return;
            }

            if (req.Method == "POST" && req.Path == "/api/drop/items")
            {
                var ctHeader = req.GetHeader("Content-Type") ?? string.Empty;
                if (ctHeader.StartsWith("application/json", StringComparison.OrdinalIgnoreCase))
                {
                    recordedJsonPosts.Add(req.BodyText);
                    await ctx.WriteJsonAsync(201, "Created", JsonSerializer.Serialize(new
                    {
                        item = new
                        {
                            id = "item-text-" + recordedJsonPosts.Count,
                            kind = "text",
                            text = "ok",
                            fromDeviceId = "dev-win-1234567890abcdef"
                        }
                    }));
                    return;
                }

                if (ctHeader.StartsWith("multipart/form-data", StringComparison.OrdinalIgnoreCase))
                {
                    capturedMultipartBody = req.BodyText;
                    await ctx.WriteJsonAsync(201, "Created", JsonSerializer.Serialize(new
                    {
                        item = new
                        {
                            id = "item-file-1",
                            kind = "file",
                            filename = "hello.txt",
                            size = 18
                        }
                    }));
                    return;
                }
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        // Seed authenticated session via poll
        var seedReq = http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll");
        using (await http.SendAsync(seedReq)) { }

        var client = new DropClient(http);

        // 1. Register device
        var reg = await client.RegisterDeviceAsync("dev-win-1234567890abcdef", "书房电脑");
        Assert.Equal("windows", reg.Platform);
        Assert.Contains("\"platform\":\"windows\"", capturedRegisterBody);

        // 2. Get devices (myDevices + familyDevices + familyMembers)
        var list = await client.GetDevicesAsync("dev-win-1234567890abcdef");
        Assert.Equal(2, list.MyDevices.Count);
        Assert.Single(list.FamilyDevices);
        Assert.Equal(2, list.FamilyMembers.Count);

        // 3. Send text to specific device (toDeviceId)
        var phoneTarget = DropTarget.ForDevice(list.MyDevices[1]);
        var textItem = await client.SendTextAsync("dev-win-1234567890abcdef", phoneTarget, "买一箱橙子");
        Assert.Equal("item-text-1", textItem.Id);

        using (var doc = JsonDocument.Parse(recordedJsonPosts[0]))
        {
            Assert.Equal("dev-phone-001122334455", doc.RootElement.GetProperty("toDeviceId").GetString());
            Assert.Equal("买一箱橙子", doc.RootElement.GetProperty("text").GetString());
        }

        // 4. Send text directly to a family member (toUserId WITHOUT toDeviceId!)
        var dadMember = list.FamilyMembers.Single(m => m.UserId == "user-dad");
        var dadTarget = DropTarget.ForFamilyMember(dadMember);
        var familyItem = await client.SendTextAsync("dev-win-1234567890abcdef", dadTarget, "晚上七点开饭");
        Assert.Equal("item-text-2", familyItem.Id);

        using (var doc = JsonDocument.Parse(recordedJsonPosts[1]))
        {
            Assert.Equal("user-dad", doc.RootElement.GetProperty("toUserId").GetString());
            Assert.False(doc.RootElement.TryGetProperty("toDeviceId", out _));
            Assert.Equal("晚上七点开饭", doc.RootElement.GetProperty("text").GetString());
        }

        // 5. Send multipart file to family device
        var sampleFile = Path.Combine(_tempDir, "hello.txt");
        File.WriteAllText(sampleFile, "Orange Drop Hello!", Encoding.UTF8);
        var momDeviceTarget = DropTarget.ForDevice(list.FamilyDevices[0]);
        var fileItem = await client.SendFileAsync("dev-win-1234567890abcdef", momDeviceTarget, sampleFile);
        Assert.Equal("item-file-1", fileItem.Id);
        Assert.NotNull(capturedMultipartBody);
        Assert.Contains("name=toDeviceId", capturedMultipartBody!.Replace("\"", ""));
        Assert.Contains("dev-mom-aabbccddeeff0011", capturedMultipartBody);
        Assert.Contains("Orange Drop Hello!", capturedMultipartBody);
    }

    [Fact]
    public async Task SendBytes_RejectsPayloadOver50MbPreflight()
    {
        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, "http://127.0.0.1:9");
        var client = new DropClient(http);
        var target = new DropTarget(DropTargetKind.Device, "dev-target-12345678", "user-1", "测试设备");

        var oversize = new byte[DropClient.MaxFileBytes + 1];
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            client.SendBytesAsync("dev-self-12345678", target, oversize, "big.bin"));
        Assert.Contains("50 MB", ex.Message);
    }

    [Fact]
    public void TargetSelectionGuard_NeverSilentlyRedirectsWhenRememberedTargetDisappears()
    {
        var directory = new DropDeviceList(
            Me: new DropUser("user-me", "我"),
            ThisDeviceId: "dev-self",
            MyDevices: new[]
            {
                new DropDevice("dev-self", "本机", "windows", true, true, 100),
                new DropDevice("dev-other", "我的另一台设备", "iphone", true, false, 200, "user-me")
            },
            FamilyDevices: new[]
            {
                new DropDevice("dev-mom", "妈妈的手机", "android", true, false, 300, "user-mom", "妈妈")
            },
            FamilyMembers: new[]
            {
                new FamilyMember("user-mom", "妈妈", true)
            });

        // Case 1: Remembered device still exists -> kept selected
        var savedPresent = new SavedDropTarget(DropTargetKind.Device, "dev-other", "user-me", "我的另一台设备");
        var okRes = TargetSelectionGuard.Resolve(savedPresent, directory);
        Assert.False(okRes.PreviousTargetMissing);
        Assert.NotNull(okRes.SelectedTarget);
        Assert.Equal("dev-other", okRes.SelectedTarget!.DeviceId);

        // Case 2: Remembered device vanished -> MUST return null, NEVER silently pick dev-other or dev-mom!
        var savedVanished = new SavedDropTarget(DropTargetKind.Device, "dev-deleted-9999", "user-me", "旧备用机");
        var lostRes = TargetSelectionGuard.Resolve(savedVanished, directory);
        Assert.True(lostRes.PreviousTargetMissing);
        Assert.Null(lostRes.SelectedTarget);
        Assert.Contains("旧备用机", lostRes.WarningMessage);

        // Case 3: Remembered family member vanished -> MUST return null, NEVER silently redirect!
        var savedMemberVanished = new SavedDropTarget(DropTargetKind.FamilyMember, null, "user-removed", "叔叔");
        var memberLostRes = TargetSelectionGuard.Resolve(savedMemberVanished, directory);
        Assert.True(memberLostRes.PreviousTargetMissing);
        Assert.Null(memberLostRes.SelectedTarget);
        Assert.Contains("叔叔", memberLostRes.WarningMessage);
    }

    [Fact]
    public async Task SendFileToFamilyMember_SendsToUserIdWithoutToDeviceId()
    {
        string? capturedMultipart = null;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Method == "POST" && req.Path == "/api/drop/items")
            {
                capturedMultipart = req.BodyText;
                await ctx.WriteJsonAsync(201, "Created", "{\"item\":{\"id\":\"fam-file-1\",\"kind\":\"file\",\"filename\":\"photo.png\",\"size\":4}}");
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var client = new DropClient(http);
        var target = DropTarget.ForFamilyMember(new FamilyMember("user-dad", "爸爸", true));

        var item = await client.SendBytesAsync("dev-self-0001", target, new byte[] { 1, 2, 3, 4 }, "photo.png", "image/png");
        Assert.Equal("fam-file-1", item.Id);
        Assert.NotNull(capturedMultipart);
        var normalized = capturedMultipart!.Replace("\"", "");
        Assert.Contains("name=toUserId", normalized);
        Assert.Contains("user-dad", normalized);
        Assert.DoesNotContain("name=toDeviceId", normalized);
    }

    [Fact]
    public void ConfigStore_HasNoHardcodedDefaultServerUrl_AndNormalizesUrls()
    {
        var store = new JsonConfigStore(_tempDir);
        var fresh = store.Load();
        Assert.Equal(string.Empty, fresh.ServerUrl);
        Assert.InRange(fresh.DeviceId.Length, 16, 64);

        Assert.Equal("https://orangehub.example.com", AppConfig.NormalizeServerUrl("orangehub.example.com/"));
        Assert.Equal("http://127.0.0.1:3000", AppConfig.NormalizeServerUrl("http://127.0.0.1:3000/?foo=1#bar"));
        Assert.Throws<ArgumentException>(() => AppConfig.NormalizeServerUrl("   "));
        Assert.Throws<ArgumentException>(() => AppConfig.NormalizeServerUrl("ftp://orangehub.example.com"));
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch { }
    }
}
