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
                    currentDeviceId = "dev-win-1234567890abcdef",
                    myDevices = new object[]
                    {
                        new { id = "dev-win-1234567890abcdef", name = "书房电脑", platform = "windows", online = true, lastSeenAt = 100 },
                        new { id = "dev-phone-001122334455", name = "我的手机", platform = "iphone", online = true, lastSeenAt = 200, userId = "user-self" }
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
        // Seed authenticated session via poll & confirm
        var seedReq = http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll");
        using (await http.SendAsync(seedReq, allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("我");

        var client = new DropClient(http);

        // 1. Register device
        var reg = await client.RegisterDeviceAsync("dev-win-1234567890abcdef", "书房电脑");
        Assert.Equal("windows", reg.Platform);
        Assert.Contains("\"platform\":\"windows\"", capturedRegisterBody);

        // 2. Get devices (myDevices + familyDevices + familyMembers + currentDeviceId contract)
        var list = await client.GetDevicesAsync("dev-win-1234567890abcdef");
        Assert.Equal("dev-win-1234567890abcdef", list.ThisDeviceId);
        Assert.True(list.MyDevices[0].IsThis);
        Assert.False(list.MyDevices[1].IsThis);
        Assert.Equal(2, list.MyDevices.Count);
        Assert.Single(list.FamilyDevices);
        Assert.Equal(2, list.FamilyMembers.Count);

        // 3. Send text to specific device (toDeviceId)
        var phoneTarget = DropTarget.ForOwnDevice(list.MyDevices[1], list.Me?.Id);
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
        Assert.Contains("name=\"toDeviceId\"", capturedMultipartBody!);
        Assert.Contains("dev-mom-aabbccddeeff0011", capturedMultipartBody);
        Assert.Contains("Orange Drop Hello!", capturedMultipartBody);
    }

    /// <summary>
    /// Parses the upload the way family-hub does (drop-relay.js parsePartHeaders): a part's name only counts as
    /// <c>name="…"</c>, and the file name comes from <c>filename*=UTF-8''…</c> before <c>filename="…"</c>. An unquoted
    /// name (what MultipartFormDataContent.Add(content, name) writes) left every field empty there: 400 in the E2E.
    /// </summary>
    [Fact]
    public async Task UploadForm_IsReadByTheServersPartHeaderRules_WithAUnicodeFileName()
    {
        var target = new DropTarget(DropTargetKind.Device, "e2e-livingroom-pc-0002", "user-1", "客厅 PC");
        using var content = new MemoryStream(Encoding.UTF8.GetBytes("zip bytes"));
        using var form = DropClient.BuildUploadForm("dev-self-12345678", target, content, "E2E 传书文件夹 \"1\".zip", "application/zip");
        var body = Encoding.UTF8.GetString(await form.ReadAsByteArrayAsync());
        var boundary = form.Headers.ContentType!.Parameters.Single(p => p.Name == "boundary").Value!.Trim('"');

        var fields = new Dictionary<string, string>();
        string? fileName = null;
        string? fileBody = null;
        foreach (var raw in body.Split("--" + boundary).Skip(1).Where(p => !p.StartsWith("--", StringComparison.Ordinal)))
        {
            var split = raw.IndexOf("\r\n\r\n", StringComparison.Ordinal);
            var headers = raw[..split];
            var value = raw[(split + 4)..].TrimEnd('\r', '\n');
            var disposition = headers.Split("\r\n").Single(l => l.StartsWith("Content-Disposition:", StringComparison.OrdinalIgnoreCase));
            var name = System.Text.RegularExpressions.Regex.Match(disposition, "(?:^|;)\\s*name=\"([^\"]*)\"", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            Assert.True(name.Success, $"server would not see a name in: {disposition}");
            if (name.Groups[1].Value == "file")
            {
                var star = System.Text.RegularExpressions.Regex.Match(disposition, "filename\\*\\s*=\\s*(?:UTF-8|utf-8)''([^;]+)");
                Assert.True(star.Success, disposition);
                fileName = Uri.UnescapeDataString(star.Groups[1].Value.Trim());
                Assert.Matches("(?:^|;)\\s*filename=\"[ -~]+\"", disposition);   // ASCII fallback for older parsers
                fileBody = value;
            }
            else
            {
                fields[name.Groups[1].Value] = value;
            }
        }

        Assert.Equal("dev-self-12345678", fields["fromDeviceId"]);
        Assert.Equal("e2e-livingroom-pc-0002", fields["toDeviceId"]);
        Assert.Equal("user-1", fields["toUserId"]);
        Assert.Equal("E2E 传书文件夹 \"1\".zip", fields["filename"]);
        Assert.Equal("E2E 传书文件夹 \"1\".zip", fileName);
        Assert.Equal("zip bytes", fileBody);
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
        var savedPresent = new SavedDropTarget(DropTargetKind.Device, "dev-other", "user-me", "我的另一台设备", IsOwnDevice: true);
        var okRes = TargetSelectionGuard.Resolve(savedPresent, directory);
        Assert.False(okRes.PreviousTargetMissing);
        Assert.NotNull(okRes.SelectedTarget);
        Assert.Equal("dev-other", okRes.SelectedTarget!.DeviceId);

        // Case 2: Remembered device vanished -> MUST return null, NEVER silently pick dev-other or dev-mom!
        var savedVanished = new SavedDropTarget(DropTargetKind.Device, "dev-deleted-9999", "user-me", "旧备用机", IsOwnDevice: true);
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
    public void TargetSelectionGuard_RejectsCrossUserSameDeviceId_NeverSilentlyRedirects()
    {
        // Composite identity (user_id, device_id): same deviceId under different users MUST NOT match!
        var directory = new DropDeviceList(
            Me: new DropUser("user-me", "我"),
            ThisDeviceId: "dev-self",
            MyDevices: new[]
            {
                new DropDevice("dev-self", "本机", "windows", true, true, 100, "user-me"),
                new DropDevice("shared-dev-id-001", "我的备用机", "iphone", true, false, 200, "user-me")
            },
            FamilyDevices: new[]
            {
                new DropDevice("shared-dev-id-001", "爸爸手机", "android", true, false, 300, "user-dad", "爸爸")
            },
            FamilyMembers: new[]
            {
                new FamilyMember("user-dad", "爸爸", true)
            });

        // Remembered mom's device with ID "shared-dev-id-001" — mom's device is gone, even though dad & me have same deviceId!
        var savedMomDevice = new SavedDropTarget(DropTargetKind.Device, "shared-dev-id-001", "user-mom", "妈妈 · Pixel", IsOwnDevice: false);
        var resMom = TargetSelectionGuard.Resolve(savedMomDevice, directory);
        Assert.True(resMom.PreviousTargetMissing);
        Assert.Null(resMom.SelectedTarget);

        // Remembered own device "only-family-has-id" vs family device with same ID -> MUST NOT cross-match!
        var directory2 = new DropDeviceList(
            Me: new DropUser("user-me", "我"),
            ThisDeviceId: "dev-self",
            MyDevices: new[] { new DropDevice("dev-self", "本机", "windows", true, true, 100, "user-me") },
            FamilyDevices: new[] { new DropDevice("dev-collision-99", "爸爸电脑", "mac", true, false, 200, "user-dad", "爸爸") },
            FamilyMembers: new[] { new FamilyMember("user-dad", "爸爸", true) });

        var savedOwn = new SavedDropTarget(DropTargetKind.Device, "dev-collision-99", "user-me", "我的旧笔记本", IsOwnDevice: true);
        var resOwn = TargetSelectionGuard.Resolve(savedOwn, directory2);
        Assert.True(resOwn.PreviousTargetMissing);
        Assert.Null(resOwn.SelectedTarget);

        // DropTarget.Matches also distinguishes composite identity
        var tOwn = DropTarget.ForOwnDevice(directory.MyDevices[1], "user-me");
        var tDad = DropTarget.ForFamilyDevice(directory.FamilyDevices[0]);
        Assert.False(tOwn.Matches(tDad));
        Assert.True(tDad.Matches(DropTarget.ForFamilyDevice(directory.FamilyDevices[0])));

        // P1-02 tail: Account switch or missing UserId on own device MUST fail closed!
        var savedNullUser = new SavedDropTarget(DropTargetKind.Device, "shared-dev-id-001", null, "我的备用机", IsOwnDevice: true);
        var resNullUser = TargetSelectionGuard.Resolve(savedNullUser, directory);
        Assert.True(resNullUser.PreviousTargetMissing);
        Assert.Null(resNullUser.SelectedTarget);

        var savedOtherAccount = new SavedDropTarget(DropTargetKind.Device, "shared-dev-id-001", "user-previous-account", "我的备用机", IsOwnDevice: true);
        var resSwitched = TargetSelectionGuard.Resolve(savedOtherAccount, directory);
        Assert.True(resSwitched.PreviousTargetMissing);
        Assert.Null(resSwitched.SelectedTarget);

        var dirNoMeId = new DropDeviceList(
            Me: null,
            ThisDeviceId: "dev-self",
            MyDevices: new[] { new DropDevice("shared-dev-id-001", "我的备用机", "iphone", true, false, 200, null) },
            FamilyDevices: Array.Empty<DropDevice>(),
            FamilyMembers: Array.Empty<FamilyMember>());
        var savedWithUser = new SavedDropTarget(DropTargetKind.Device, "shared-dev-id-001", "user-me", "我的备用机", IsOwnDevice: true);
        var resNoMe = TargetSelectionGuard.Resolve(savedWithUser, dirNoMeId);
        Assert.True(resNoMe.PreviousTargetMissing);
        Assert.Null(resNoMe.SelectedTarget);
    }

    [Fact]
    public void ParseDeviceList_PrefersCurrentDeviceIdAndSupportsLegacyThisDeviceIdFallback()
    {
        using var docCurrent = JsonDocument.Parse(JsonSerializer.Serialize(new
        {
            currentDeviceId = "dev-current-1111",
            thisDeviceId = "dev-legacy-9999",
            myDevices = new[]
            {
                new { id = "dev-current-1111", name = "本机", platform = "windows", online = true },
                new { id = "dev-other-2222", name = "手机", platform = "iphone", online = true }
            },
            familyDevices = Array.Empty<object>(),
            familyMembers = Array.Empty<object>()
        }));
        var parsed1 = DropClient.ParseDeviceList(docCurrent.RootElement, null);
        Assert.Equal("dev-current-1111", parsed1.ThisDeviceId);
        Assert.True(parsed1.MyDevices[0].IsThis);
        Assert.False(parsed1.MyDevices[1].IsThis);

        using var docLegacy = JsonDocument.Parse(JsonSerializer.Serialize(new
        {
            thisDeviceId = "dev-legacy-9999",
            myDevices = new[] { new { id = "dev-legacy-9999", name = "旧本机", platform = "windows", online = true } },
            familyDevices = Array.Empty<object>(),
            familyMembers = Array.Empty<object>()
        }));
        var parsed2 = DropClient.ParseDeviceList(docLegacy.RootElement, null);
        Assert.Equal("dev-legacy-9999", parsed2.ThisDeviceId);
        Assert.True(parsed2.MyDevices[0].IsThis);
    }

    [Fact]
    public async Task MultiFileSendBatch_PartialSuccess_ReportsCountsAndRetriesOnlyFailedFiles()
    {
        var attempts = new Dictionary<string, int>(StringComparer.Ordinal);
        var files = new[] { "a.txt", "b.txt", "c.txt" };

        // First run: a.txt & b.txt succeed, c.txt fails
        var firstResult = await MultiFileSendBatch.SendFilesAsync(files, (path, _) =>
        {
            attempts[path] = attempts.GetValueOrDefault(path) + 1;
            if (path == "c.txt" && attempts[path] == 1)
            {
                throw new IOException("模拟网络波动");
            }
            return Task.CompletedTask;
        });

        Assert.False(firstResult.AllSucceeded);
        Assert.Equal(2, firstResult.SucceededFiles.Count);
        var failed = Assert.Single(firstResult.FailedFiles);
        Assert.Equal("c.txt", failed.FilePath);
        Assert.Equal(new[] { "c.txt" }, firstResult.RemainingUnsentFiles);
        Assert.Contains("已成功 2 个", firstResult.BuildSummaryMessage());
        Assert.Contains("失败 1 个", firstResult.BuildSummaryMessage());
        Assert.Contains("c.txt", firstResult.BuildSummaryMessage());

        // Retry using RemainingUnsentFiles MUST ONLY re-send c.txt (never a.txt or b.txt!)
        var retryResult = await MultiFileSendBatch.SendFilesAsync(firstResult.RemainingUnsentFiles, (path, _) =>
        {
            attempts[path] = attempts.GetValueOrDefault(path) + 1;
            return Task.CompletedTask;
        });

        Assert.True(retryResult.AllSucceeded);
        Assert.Equal(1, attempts["a.txt"]);
        Assert.Equal(1, attempts["b.txt"]);
        Assert.Equal(2, attempts["c.txt"]);
    }

    [Fact]
    public async Task MultiFileSendBatch_ProgressCallbackThrowingAcrossThreads_DoesNotAbortBatch()
    {
        var files = new[] { "f1.txt", "f2.txt", "f3.txt" };
        var sent = new List<string>();

        var result = await MultiFileSendBatch.SendFilesAsync(
            files,
            async (path, ct) =>
            {
                await Task.Run(() => sent.Add(path), ct).ConfigureAwait(false);
            },
            onProgress: (index, _, _) =>
            {
                if (index >= 2)
                {
                    // Simulate a UI cross-thread / disposed-control exception inside progress callback
                    throw new InvalidOperationException("Cross-thread UI exception simulated");
                }
            });

        Assert.True(result.AllSucceeded);
        Assert.Equal(files, result.SucceededFiles);
        Assert.Empty(result.FailedFiles);
        Assert.Empty(result.RemainingUnsentFiles);
        Assert.Equal(files, sent);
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
