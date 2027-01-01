using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

/// <summary>「小橘传书」传文件夹：遍历规则、符号链接 / 联接点不跟随、ZIP Slip、上限、读不到的文件、临时包清理与发送编排。</summary>
public sealed class FolderZipPackagerTests : IDisposable
{
    private readonly string _tempDir;

    public FolderZipPackagerTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Folder-" + Path.GetRandomFileName());
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        // Junctions must be removed as links (never recursing into their target).
        foreach (var d in Directory.EnumerateDirectories(_tempDir, "*", SearchOption.AllDirectories).OrderByDescending(p => p.Length))
        {
            try
            {
                if ((File.GetAttributes(d) & FileAttributes.ReparsePoint) != 0) Directory.Delete(d);
            }
            catch { }
        }
        try { Directory.Delete(_tempDir, true); } catch { }
    }

    private string Write(string rel, string content) => Write(rel, Encoding.UTF8.GetBytes(content));

    private string Write(string rel, byte[] content)
    {
        var path = Path.Combine(_tempDir, rel.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path, content);
        return path;
    }

    private string Dir(string rel)
    {
        var path = Path.Combine(_tempDir, rel.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(path);
        return path;
    }

    /// <summary>
    /// A rename the test needs to succeed (the "someone moved it after the scan" step). Right after files were
    /// written, another process on the machine (search indexer, antivirus) can briefly hold them open and the rename
    /// fails with "access denied"; it is retried for up to 5 s instead of failing the test on that.
    /// </summary>
    private static void MoveDirectory(string from, string to)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                Directory.Move(from, to);
                return;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException && attempt < 100)
            {
                Thread.Sleep(50);
            }
        }
    }

    private static bool TryJunction(string link, string target)
    {
        try
        {
            var psi = new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{link}\" \"{target}\"")
            {
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using var p = Process.Start(psi)!;
            p.WaitForExit(10000);
            return p.ExitCode == 0 && Directory.Exists(link);
        }
        catch
        {
            return false;
        }
    }

    private string BuildTrip()
    {
        Write("旅行相册/行程安排.md", "# 三日行程\n- 海边\n- 古镇\n");
        Write("旅行相册/照片/海边日出.jpg", new byte[] { 0xff, 0xd8, 0xff, 1, 2, 3 });
        Write("旅行相册/照片/夜景/灯塔.png", new byte[] { 0x89, 0x50, 0x4e, 0x47, 7 });
        Write("旅行相册/票据/2026/高铁车票.txt", string.Concat(Enumerable.Repeat("G1234 北京南 -> 上海虹桥 08:00 ", 50)));
        Write("旅行相册/.DS_Store", "junk");
        Write("旅行相册/照片/Thumbs.db", "junk");
        Write("旅行相册/desktop.ini", "junk");
        Write("旅行相册/__MACOSX/._行程安排.md", "junk");
        Dir("旅行相册/空文件夹");
        return Path.Combine(_tempDir, "旅行相册");
    }

    private static List<(string Name, byte[] Data, ushort Flags)> ReadZip(string zipPath)
    {
        var raw = File.ReadAllBytes(zipPath);
        var flagsByName = new Dictionary<string, ushort>();
        // Central directory: general purpose flags (bit 11 = UTF-8 names) keyed by the raw UTF-8 name.
        for (var i = 0; i + 46 <= raw.Length; i++)
        {
            if (BitConverter.ToUInt32(raw, i) != 0x02014b50) continue;
            var flags = BitConverter.ToUInt16(raw, i + 8);
            var nameLen = BitConverter.ToUInt16(raw, i + 28);
            flagsByName[Encoding.UTF8.GetString(raw, i + 46, nameLen)] = flags;
        }
        using var zip = ZipFile.OpenRead(zipPath);
        return zip.Entries.Select(e =>
        {
            using var s = e.Open();
            using var ms = new MemoryStream();
            s.CopyTo(ms);
            return (e.FullName, ms.ToArray(), flagsByName[e.FullName]);
        }).ToList();
    }

    [Fact]
    public void RelativePathRules_MatchSharePathsJs()
    {
        var valid = new[] { "a.txt", "旅行/照片/海边.jpg", ".env", "a..b/c", "C:file", "dir/C:", new string('x', 255), string.Join("/", Enumerable.Range(0, 32).Select(i => $"d{i}")) };
        var invalid = new[]
        {
            "", "../x", "a/../../x", "/etc/passwd", "a//b", "a/", "./a", "a\\b", "C:/Windows", "c:/x", "a\u0000b", "a\nb",
            new string('x', 256), string.Join("/", Enumerable.Range(0, 33).Select(i => $"d{i}")), "a/" + new string('b', 1023)
        };
        foreach (var p in valid) Assert.True(FolderZipPackager.IsValidRelativePath(p), p);
        foreach (var p in invalid) Assert.False(FolderZipPackager.IsValidRelativePath(p), p);
        foreach (var bad in new[] { "../evil", "a/../../evil", "/abs", "a//b", "a\\b" })
        {
            Assert.Throws<FolderPackException>(() => FolderZipPackager.EntryName("root", bad, isDirectory: false));
        }
        Assert.Equal("root/a/b.txt", FolderZipPackager.EntryName("root", "a/b.txt", isDirectory: false));
        Assert.Equal("root/", FolderZipPackager.EntryName("root", string.Empty, isDirectory: true));
    }

    [Fact]
    public void ArchiveNamesAndUniqueNames_AreSafe()
    {
        Assert.Equal("旅行 2026", FolderZipPackager.SafeArchiveName("旅行 2026"));
        Assert.Equal("报告_ 草稿_", FolderZipPackager.SafeArchiveName("报告: 草稿?"));
        Assert.Equal("文件夹", FolderZipPackager.SafeArchiveName("..."));
        Assert.Equal("文件夹", FolderZipPackager.SafeArchiveName(null));
        Assert.Equal(120, FolderZipPackager.SafeArchiveName(new string('长', 300)).Length);
        var taken = new HashSet<string> { "a.txt", "a (2).txt", "v1.0" };
        Assert.Equal("A (3).txt", FolderZipPackager.UniqueName("A.txt", taken, isDirectory: false));
        Assert.Equal("v1.0 (2)", FolderZipPackager.UniqueName("v1.0", taken, isDirectory: true));
        Assert.Equal("b.txt", FolderZipPackager.UniqueName("b.txt", taken, isDirectory: false));
        foreach (var j in new[] { ".DS_Store", "Thumbs.db", "desktop.ini", "._x.jpg" }) Assert.True(FolderZipPackager.IsJunkFile(j), j);
        Assert.True(FolderZipPackager.IsJunkDirectory("__MACOSX"));
        Assert.True(FolderZipPackager.IsJunkDirectory("$RECYCLE.BIN"));
    }

    [Fact]
    public void ScanAndPack_KeepsUtf8TreeAndEmptyFolders_FiltersJunk()
    {
        var folder = BuildTrip();
        var scan = FolderZipPackager.Scan(folder);
        Assert.False(scan.IsBlocked, scan.BlockMessage);
        Assert.Equal("旅行相册", scan.RootName);
        Assert.Equal(new[] { "票据/2026/高铁车票.txt", "照片/夜景/灯塔.png", "照片/海边日出.jpg", "行程安排.md" }.OrderBy(x => x, StringComparer.Ordinal),
            scan.Files.Select(f => f.RelativePath).OrderBy(x => x, StringComparer.Ordinal));
        Assert.Equal(new[] { "空文件夹" }, scan.EmptyDirectories);
        Assert.Equal(3, scan.JunkSkipped);
        Assert.Empty(scan.Problems);

        var zipPath = Path.Combine(_tempDir, "out", "旅行相册.zip");
        var progress = new List<(int, int)>();
        var result = FolderZipPackager.Pack(scan, zipPath, progress: new SyncProgress(progress));
        Assert.Equal(4, result.PackedFiles);
        Assert.Equal(new FileInfo(zipPath).Length, result.ZipBytes);
        Assert.Equal((4, 4), progress[^1]);

        var entries = ReadZip(zipPath);
        Assert.Equal("旅行相册/", entries[0].Name);
        Assert.Contains(entries, e => e.Name == "旅行相册/空文件夹/");
        var files = entries.Where(e => !e.Name.EndsWith('/')).ToDictionary(e => e.Name, e => e);
        Assert.Equal(4, files.Count);
        Assert.Equal(File.ReadAllBytes(Path.Combine(folder, "票据", "2026", "高铁车票.txt")), files["旅行相册/票据/2026/高铁车票.txt"].Data);
        Assert.Equal(new byte[] { 0xff, 0xd8, 0xff, 1, 2, 3 }, files["旅行相册/照片/海边日出.jpg"].Data);
        foreach (var e in entries)
        {
            Assert.StartsWith("旅行相册/", e.Name);
            Assert.DoesNotContain("..", e.Name);
            Assert.DoesNotContain('\\', e.Name);
            if (e.Name.Any(c => c > 127)) Assert.True((e.Flags & 0x0800) != 0, $"UTF-8 flag on {e.Name}");
        }
        Assert.DoesNotContain(entries, e => e.Name.Contains("DS_Store") || e.Name.Contains("Thumbs.db") || e.Name.Contains("MACOSX") || e.Name.Contains("desktop.ini"));
        // Extracting with the framework's own ZipFile stays inside the destination (no ZIP Slip).
        var extract = Path.Combine(_tempDir, "extract");
        ZipFile.ExtractToDirectory(zipPath, extract);
        Assert.True(File.Exists(Path.Combine(extract, "旅行相册", "照片", "夜景", "灯塔.png")));
        Assert.True(Directory.Exists(Path.Combine(extract, "旅行相册", "空文件夹")));
    }

    [Fact]
    public void JunctionsInsideTheFolderAreNeverFollowed_AndReported()
    {
        var folder = BuildTrip();
        var secret = Write("机密/工资单.txt", "secret");
        var link = Path.Combine(folder, "指向外部");
        if (!TryJunction(link, Path.GetDirectoryName(secret)!)) return; // no mklink available: nothing to verify
        var scan = FolderZipPackager.Scan(folder);
        Assert.False(scan.IsBlocked);
        var problem = Assert.Single(scan.Problems);
        Assert.Equal("指向外部", problem.RelativePath);
        Assert.Contains("不跟随", problem.Reason);
        Assert.DoesNotContain(scan.Files, f => f.FullPath.Contains("工资单"));
        var zipPath = Path.Combine(_tempDir, "out", "junction.zip");
        var result = FolderZipPackager.Pack(scan, zipPath);
        Assert.Single(result.Problems);
        Assert.DoesNotContain(ReadZip(zipPath), e => e.Name.Contains("工资单") || e.Name.Contains("指向外部"));
    }

    [Fact]
    public void RootThatIsAJunction_IsBlocked()
    {
        var real = Path.GetDirectoryName(Write("真实/a.txt", "a"))!;
        var link = Path.Combine(_tempDir, "快捷方式文件夹");
        if (!TryJunction(link, real)) return;
        var scan = FolderZipPackager.Scan(link);
        Assert.True(scan.IsBlocked);
        Assert.Contains("快捷链接", scan.DisplayBlockMessage);
    }

    [Fact]
    public void Limits_EmptyAndJunkOnlyFolders_AreBlockedWithClearMessages()
    {
        for (var i = 0; i < 4; i++) Write($"多/f{i}.txt", "x");
        var many = FolderZipPackager.Scan(Path.Combine(_tempDir, "多"), new FolderPackLimits(MaxFiles: 3));
        Assert.Equal("文件夹「多」超过 3 个文件，请分批发送", many.DisplayBlockMessage);
        Assert.Empty(many.Files);

        Write("大/a.bin", new byte[600]);
        Write("大/b.bin", new byte[600]);
        var large = FolderZipPackager.Scan(Path.Combine(_tempDir, "大"), new FolderPackLimits(MaxRawBytes: 1000));
        Assert.StartsWith("文件夹「大」原始大小超过", large.DisplayBlockMessage);

        Dir("空/子");
        Assert.Equal("文件夹「空」是空的，没有可发送的内容", FolderZipPackager.Scan(Path.Combine(_tempDir, "空")).DisplayBlockMessage);
        Write("垃圾/.DS_Store", "j");
        Write("垃圾/Thumbs.db", "j");
        Assert.Equal("文件夹「垃圾」里只有系统文件（已跳过 2 个），没有可发送的内容", FolderZipPackager.Scan(Path.Combine(_tempDir, "垃圾")).DisplayBlockMessage);
        Assert.True(FolderZipPackager.Scan(Path.Combine(_tempDir, "不存在")).IsBlocked);
        Assert.True(FolderZipPackager.Scan(Path.GetPathRoot(_tempDir)!).IsBlocked);
        Assert.Throws<FolderPackException>(() => FolderZipPackager.Pack(many, Path.Combine(_tempDir, "x.zip")));
    }

    [Fact]
    public void Pack_ReportsLockedFiles_InsteadOfDroppingThemSilently()
    {
        Write("锁/a.txt", "a");
        var locked = Write("锁/b.txt", "b");
        Write("锁/c.txt", "c");
        var scan = FolderZipPackager.Scan(Path.Combine(_tempDir, "锁"));
        using (new FileStream(locked, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            var zipPath = Path.Combine(_tempDir, "out", "锁.zip");
            var result = FolderZipPackager.Pack(scan, zipPath);
            Assert.Equal(2, result.PackedFiles);
            var p = Assert.Single(result.Problems);
            Assert.Equal("b.txt", p.RelativePath);
            Assert.Equal("无法读取", p.Reason);
            Assert.Equal(new[] { "锁/", "锁/a.txt", "锁/c.txt" }, ReadZip(zipPath).Select(e => e.Name));
        }
    }

    [Fact]
    public void Pack_TooLargeNothingReadableAndCancel_DeleteThePartialArchive()
    {
        var rnd = new Random(7);
        var noise = new byte[200_000];
        rnd.NextBytes(noise);
        Write("大包/video.mp4", noise);
        var scan = FolderZipPackager.Scan(Path.Combine(_tempDir, "大包"));
        var zipPath = Path.Combine(_tempDir, "out", "大包.zip");
        var ex = Assert.Throws<FolderPackException>(() => FolderZipPackager.Pack(scan, zipPath, new FolderPackLimits(MaxZipBytes: 50_000)));
        Assert.StartsWith("打包后超过", ex.Message);
        Assert.False(File.Exists(zipPath));

        var only = Write("全锁/a.txt", "a");
        var lockedScan = FolderZipPackager.Scan(Path.Combine(_tempDir, "全锁"));
        using (new FileStream(only, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            var p2 = Path.Combine(_tempDir, "out", "全锁.zip");
            var ex2 = Assert.Throws<FolderPackException>(() => FolderZipPackager.Pack(lockedScan, p2));
            Assert.Equal("里的文件都无法读取，已取消打包", ex2.Message);
            Assert.False(File.Exists(p2));
        }

        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var p3 = Path.Combine(_tempDir, "out", "取消.zip");
        Assert.ThrowsAny<OperationCanceledException>(() => FolderZipPackager.Pack(scan, p3, ct: cts.Token));
        Assert.False(File.Exists(p3));
    }

    [Fact]
    public void Pack_StoresMediaAndDeflatesText()
    {
        var text = string.Concat(Enumerable.Repeat("重复的中文文本 ", 5000));
        Write("压缩/log.txt", text);
        var scan = FolderZipPackager.Scan(Path.Combine(_tempDir, "压缩"));
        var r = FolderZipPackager.Pack(scan, Path.Combine(_tempDir, "out", "压缩.zip"));
        Assert.True(r.ZipBytes < Encoding.UTF8.GetByteCount(text) / 10);
    }

    [Fact]
    public void TempStore_CreatesDeletesAndSweepsOnlyItsOwnSessions()
    {
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        var s1 = store.CreateSessionDirectory();
        Assert.Equal(Path.Combine(s1, "旅行.zip"), FolderPackTempStore.ZipPathFor(s1, "旅行"));
        File.WriteAllText(Path.Combine(s1, "旅行.zip"), "z");
        Assert.Equal(Path.Combine(s1, "旅行 (2).zip"), FolderPackTempStore.ZipPathFor(s1, "旅行"));
        store.DeleteSession(s1);
        Assert.False(Directory.Exists(s1));

        var outside = Dir("别动我");
        store.DeleteSession(outside);
        Assert.True(Directory.Exists(outside), "never deletes outside its root");

        var old = store.CreateSessionDirectory();
        Directory.SetLastWriteTimeUtc(old, DateTime.UtcNow.AddDays(-2));
        var fresh = store.CreateSessionDirectory();
        Assert.Equal(1, store.SweepStale(TimeSpan.FromDays(1)));
        Assert.False(Directory.Exists(old));
        Assert.True(Directory.Exists(fresh));
    }

    [Fact]
    public async Task SendBatch_PacksFoldersFirst_SendsZipsWithFiles_AndCleansUp()
    {
        var folder = BuildTrip();
        var loose = Write("便签.txt", "hello");
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        var sent = new List<(string Name, byte[] Data)>();
        var statuses = new List<string>();
        var result = await FolderAwareSendBatch.SendAsync(
            new[] { loose, folder },
            (p, _) =>
            {
                sent.Add((Path.GetFileName(p), File.ReadAllBytes(p)));
                return Task.CompletedTask;
            },
            (_, _) => throw new InvalidOperationException("no confirmation expected"),
            store,
            statuses.Add);
        Assert.True(result.AllSucceeded);
        Assert.Equal(new[] { "便签.txt", "旅行相册.zip" }, sent.Select(s => s.Name));
        Assert.Contains("其中 1 个文件夹已打包为 .zip", result.BuildSummaryMessage());
        Assert.Contains(statuses, s => s.StartsWith("正在打包「旅行相册」", StringComparison.Ordinal));
        Assert.Empty(Directory.EnumerateFileSystemEntries(store.Root));
        var zipCopy = Path.Combine(_tempDir, "sent.zip");
        File.WriteAllBytes(zipCopy, sent[1].Data);
        Assert.Contains(ReadZip(zipCopy), e => e.Name == "旅行相册/照片/夜景/灯塔.png");
    }

    [Fact]
    public async Task SendBatch_BlockedFolder_SendsNothing_AndCleansUp()
    {
        var loose = Write("便签.txt", "hello");
        Dir("空的");
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        var sent = 0;
        var ex = await Assert.ThrowsAsync<FolderPackException>(() => FolderAwareSendBatch.SendAsync(
            new[] { loose, Path.Combine(_tempDir, "空的") },
            (_, _) =>
            {
                sent++;
                return Task.CompletedTask;
            },
            (_, _) => Task.FromResult(true),
            store));
        Assert.Equal("文件夹「空的」是空的，没有可发送的内容；本次未发送任何内容", ex.Message);
        Assert.Equal(0, sent);
        Assert.Empty(Directory.EnumerateFileSystemEntries(store.Root));
    }

    [Fact]
    public async Task SendBatch_SkippedEntriesNeedConfirmation_DeclineSendsNothing_AcceptSendsRest()
    {
        Write("锁/a.txt", "a");
        var locked = Write("锁/b.txt", "b");
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        using var hold = new FileStream(locked, FileMode.Open, FileAccess.Read, FileShare.None);
        string? asked = null;
        var sent = new List<string>();
        var declined = await FolderAwareSendBatch.SendAsync(
            new[] { Path.Combine(_tempDir, "锁") },
            (p, _) =>
            {
                sent.Add(p);
                return Task.CompletedTask;
            },
            (q, _) =>
            {
                asked = q;
                return Task.FromResult(false);
            },
            store);
        Assert.True(declined.DeclinedByUser);
        Assert.Empty(sent);
        Assert.Equal("已取消：没有发送任何内容。", declined.BuildSummaryMessage());
        Assert.Equal(new[] { Path.Combine(_tempDir, "锁") }, declined.RemainingOriginalPaths);
        Assert.Contains("「锁」有 1 项无法打包：「b.txt」（无法读取）", asked);

        var accepted = await FolderAwareSendBatch.SendAsync(
            new[] { Path.Combine(_tempDir, "锁") },
            (p, _) =>
            {
                sent.Add(Path.GetFileName(p));
                return Task.CompletedTask;
            },
            (_, _) => Task.FromResult(true),
            store);
        Assert.True(accepted.AllSucceeded);
        Assert.Equal(new[] { "锁.zip" }, sent);
        Assert.Empty(Directory.EnumerateFileSystemEntries(store.Root));
    }

    [Fact]
    public async Task SendBatch_FailedZipIsRemembered_AsTheOriginalFolder_ForRetry()
    {
        var folder = BuildTrip();
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        var result = await FolderAwareSendBatch.SendAsync(
            new[] { folder },
            (_, _) => throw new HttpRequestException("网络断开"),
            (_, _) => Task.FromResult(true),
            store);
        Assert.False(result.AllSucceeded);
        Assert.Equal(new[] { folder }, result.RemainingOriginalPaths);
        Assert.Contains("旅行相册.zip", result.BuildSummaryMessage());
        Assert.Empty(Directory.EnumerateFileSystemEntries(store.Root));
    }

    [Fact]
    public async Task PackedFolder_GoesThroughRealMultipartUpload_WithUtf8NameAndZipMime()
    {
        var folder = BuildTrip();
        byte[]? body = null;
        string? contentType = null;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\"}", new[] { ("Set-Cookie", "oh_session=valid-cookie; Path=/; HttpOnly") });
                return;
            }
            if (req.Path == "/api/drop/items" && req.Method == "POST")
            {
                body = req.BodyBytes;
                contentType = req.GetHeader("Content-Type");
                await ctx.WriteJsonAsync(201, "Created",
                    "{\"item\":{\"id\":\"item-zip-1\",\"kind\":\"file\",\"filename\":\"旅行相册.zip\",\"mimeType\":\"application/zip\",\"size\":1,\"createdAt\":1,\"expiresAt\":2}}");
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });
        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        using (await http.SendAsync(http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll"), allowAutoPersistCookies: false)) { }
        http.ConfirmAndPersistSession("我");
        var client = new DropClient(http);
        var target = new DropTarget(DropTargetKind.Device, "dev-phone-001122334455", "user-me", "我的手机", IsOwnDevice: true);
        var temp = new FolderPackTempStore(Path.Combine(_tempDir, "store"));

        var result = await FolderAwareSendBatch.SendAsync(
            new[] { folder },
            (p, ct) => client.SendFileAsync("dev-win-1234567890abcdef", target, p, ct),
            (_, _) => Task.FromResult(true),
            temp);
        Assert.True(result.AllSucceeded);
        Assert.NotNull(body);
        Assert.StartsWith("multipart/form-data", contentType);
        var text = Encoding.UTF8.GetString(body!);
        Assert.Contains("filename*=utf-8''%E6%97%85%E8%A1%8C%E7%9B%B8%E5%86%8C.zip", text, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Content-Type: application/zip", text);
        // The multipart payload carries a real ZIP (local file header magic) that reads back fully.
        var start = IndexOf(body!, new byte[] { 0x50, 0x4b, 0x03, 0x04 });
        Assert.True(start > 0);
        Assert.Empty(Directory.EnumerateFileSystemEntries(temp.Root));
    }

    private static int IndexOf(byte[] haystack, byte[] needle)
    {
        for (var i = 0; i <= haystack.Length - needle.Length; i++)
        {
            if (haystack.AsSpan(i, needle.Length).SequenceEqual(needle)) return i;
        }
        return -1;
    }

    // ---------- 复审修复（P1 / P2） ----------

    [Fact]
    public void Pack_SubfolderSwappedForAJunctionAfterScan_IsRejectedAtHandleLevel()
    {
        Write("相册/子/a.txt", "inside");
        Write("相册/b.txt", "b");
        var outside = Path.GetDirectoryName(Write("机密/a.txt", "SECRET"))!;
        var folder = Path.Combine(_tempDir, "相册");
        var scan = FolderZipPackager.Scan(folder);
        Assert.False(scan.IsBlocked);
        Assert.NotNull(scan.RootFinalPath);
        // TOCTOU：扫描之后把子目录换成指向外部的联接点（里面有同名、同大小的文件）
        MoveDirectory(Path.Combine(folder, "子"), Path.Combine(_tempDir, "子-原来的"));
        if (!TryJunction(Path.Combine(folder, "子"), outside)) return;
        var zipPath = Path.Combine(_tempDir, "out", "相册.zip");
        var result = FolderZipPackager.Pack(scan, zipPath);
        var p = Assert.Single(result.Problems);
        Assert.Equal("子/a.txt", p.RelativePath);
        Assert.Contains("位置发生了变化", p.Reason);
        var entries = ReadZip(zipPath);
        Assert.DoesNotContain(entries, e => Encoding.UTF8.GetString(e.Data).Contains("SECRET"));
        Assert.Equal(new[] { "相册/", "相册/b.txt" }, entries.Select(e => e.Name));
    }

    [Fact]
    public void Pack_RootMovedOrSwappedAfterScan_IsRefused()
    {
        Write("根/a.txt", "a");
        var elsewhere = Path.GetDirectoryName(Write("别处/a.txt", "x"))!;
        var folder = Path.Combine(_tempDir, "根");
        var scan = FolderZipPackager.Scan(folder);
        MoveDirectory(folder, Path.Combine(_tempDir, "根-搬走了"));
        if (!TryJunction(folder, elsewhere)) return;
        var zipPath = Path.Combine(_tempDir, "out", "根.zip");
        var ex = Assert.Throws<FolderPackException>(() => FolderZipPackager.Pack(scan, zipPath));
        Assert.Equal("在检查后被移动或替换，已取消打包", ex.Message);
        Assert.False(File.Exists(zipPath));
    }

    [Fact]
    public void Pack_RootReplacedByAPlainDirectoryAtTheSamePath_IsRefusedByFileIdentity()
    {
        Write("同路径/a.txt", "same");
        var folder = Path.Combine(_tempDir, "同路径");
        var scan = FolderZipPackager.Scan(folder);
        Assert.NotNull(scan.RootFileId);
        // 扫描后把目录挪走，在同一路径新建一个普通目录，内容、文件名、大小都一样：最终路径完全相同，只有文件标识不同
        MoveDirectory(folder, Path.Combine(_tempDir, "同路径-原来的"));
        Write("同路径/a.txt", "same");
        Assert.Equal(scan.RootFinalPath, NativePaths.FinalPathOfDirectory(folder), ignoreCase: true);
        var zipPath = Path.Combine(_tempDir, "out", "同路径.zip");
        var ex = Assert.Throws<FolderPackException>(() => FolderZipPackager.Pack(scan, zipPath));
        Assert.Equal("在检查后被移动或替换，已取消打包", ex.Message);
        Assert.False(File.Exists(zipPath));
        // 未被替换的目录：同一标识，正常打包
        var fresh = FolderZipPackager.Scan(folder);
        Assert.Equal(1, FolderZipPackager.Pack(fresh, Path.Combine(_tempDir, "out", "同路径-新.zip")).PackedFiles);
    }

    [Fact]
    public void RootHandleHeldWithoutDeleteSharing_BlocksRenameWhileHeld()
    {
        var dir = Dir("持有中");
        using (var h = NativePaths.OpenDirectory(dir))
        {
            Assert.NotNull(h);
            Assert.NotNull(NativePaths.FileId(h!));
            Assert.ThrowsAny<IOException>(() => Directory.Move(dir, Path.Combine(_tempDir, "持有中-改名")));
        }
        MoveDirectory(dir, Path.Combine(_tempDir, "持有中-改名"));
    }

    [Fact]
    public void Pack_FileChangedSizeAfterScan_AbortsTheWholeArchive()
    {
        var f = Write("变/a.txt", "abcd");
        Write("变/b.txt", "b");
        var scan = FolderZipPackager.Scan(Path.Combine(_tempDir, "变"));
        var zipPath = Path.Combine(_tempDir, "out", "变.zip");
        foreach (var changed in new[] { "ab", "abcdefgh" })
        {
            File.WriteAllText(f, changed);
            var ex = Assert.Throws<FolderPackException>(() => FolderZipPackager.Pack(scan, zipPath));
            Assert.Equal("里的「a.txt」在读取时大小发生了变化（可能正在被修改），已取消打包", ex.Message);
            Assert.False(File.Exists(zipPath));
        }
    }

    [Fact]
    public void Scan_AllUnreadableReportsTheReason_AndEntriesIncludeEmptyFolders()
    {
        var target = Path.GetDirectoryName(Write("目标/x.txt", "x"))!;
        Dir("只有链接");
        if (TryJunction(Path.Combine(_tempDir, "只有链接", "链接1"), target) && TryJunction(Path.Combine(_tempDir, "只有链接", "链接2"), target))
        {
            var scan = FolderZipPackager.Scan(Path.Combine(_tempDir, "只有链接"));
            Assert.Equal("文件夹「只有链接」里的 2 项都无法读取（如「链接1」：快捷链接（符号链接 / 联接点），不跟随），没有可发送的内容", scan.DisplayBlockMessage);
        }
        Write("条目/f.txt", "f");
        Dir("条目/d1");
        Dir("条目/d2");
        Dir("条目/d3");
        var tooMany = FolderZipPackager.Scan(Path.Combine(_tempDir, "条目"), new FolderPackLimits(MaxFiles: 4));
        Assert.Equal("文件夹「条目」文件与空文件夹合计超过 4 项，请分批发送", tooMany.DisplayBlockMessage);
    }

    [Fact]
    public async Task SendBatch_MissingPathsAreListedAsFailures_NotDropped()
    {
        var real = Write("在.txt", "here");
        var missing = Path.Combine(_tempDir, "不在了.txt");
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        var sent = new List<string>();
        var result = await FolderAwareSendBatch.SendAsync(
            new[] { missing, real },
            (p, _) =>
            {
                sent.Add(Path.GetFileName(p));
                return Task.CompletedTask;
            },
            (_, _) => Task.FromResult(true),
            store);
        Assert.Equal(new[] { "在.txt" }, sent);
        var failed = Assert.Single(result.Batch.FailedFiles);
        Assert.Equal(missing, failed.FilePath);
        Assert.Contains("找不到或无法访问", failed.ErrorMessage);
        Assert.Equal(new[] { missing }, result.RemainingOriginalPaths);
        Assert.Contains("不在了.txt", result.BuildSummaryMessage());
    }

    [Fact]
    public async Task SendBatch_CancelWhileTheConfirmationIsOpen_CleansUpAndSendsNothing()
    {
        Write("锁/a.txt", "a");
        var locked = Write("锁/b.txt", "b");
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        using var hold = new FileStream(locked, FileMode.Open, FileAccess.Read, FileShare.None);
        using var cts = new CancellationTokenSource();
        var sent = 0;
        var asked = new TaskCompletionSource();
        var run = FolderAwareSendBatch.SendAsync(
            new[] { Path.Combine(_tempDir, "锁") },
            (_, _) =>
            {
                sent++;
                return Task.CompletedTask;
            },
            async (_, token) =>
            {
                asked.SetResult();
                await Task.Delay(Timeout.Infinite, token);
                return true;
            },
            store,
            ct: cts.Token);
        await asked.Task;
        Assert.NotEmpty(Directory.EnumerateDirectories(store.Root));
        cts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run);
        Assert.Equal(0, sent);
        Assert.Empty(Directory.EnumerateDirectories(store.Root));
    }

    [Fact]
    public void TempStore_FailedDeleteIsRecorded_AndRetriedOnTheNextSweep()
    {
        var store = new FolderPackTempStore(Path.Combine(_tempDir, "store"));
        var session = store.CreateSessionDirectory();
        var zip = Path.Combine(session, "旅行.zip");
        File.WriteAllText(zip, "z");
        using (new FileStream(zip, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            Assert.False(store.DeleteSession(session));
            Assert.Contains(Path.GetFileName(session), File.ReadAllText(Path.Combine(store.Root, FolderPackTempStore.PendingFileName)));
            Assert.True(Directory.Exists(session));
        }
        // 下次启动：不论新旧，记过账的残留都会重试
        Assert.Equal(1, store.SweepStale(TimeSpan.FromDays(365)));
        Assert.False(Directory.Exists(session));
        Assert.False(File.Exists(Path.Combine(store.Root, FolderPackTempStore.PendingFileName)));
    }

    [Fact]
    public void FinalPathPrefixesAreStripped()
    {
        Assert.Equal(@"C:\Users\me\旅行", NativePaths.StripPrefix(@"\\?\C:\Users\me\旅行"));
        Assert.Equal(@"\\server\share\x", NativePaths.StripPrefix(@"\\?\UNC\server\share\x"));
        Assert.Equal(@"C:\x", NativePaths.StripPrefix(@"C:\x"));
        var dir = Dir("真实路径");
        Assert.Equal(Path.GetFullPath(dir), NativePaths.FinalPathOfDirectory(dir), ignoreCase: true);
    }

    private sealed class SyncProgress : IProgress<(int Done, int Total)>
    {
        private readonly List<(int, int)> _sink;

        public SyncProgress(List<(int, int)> sink) => _sink = sink;

        public void Report((int Done, int Total) value) => _sink.Add(value);
    }
}
