namespace OrangeHub.Core.Drop;

/// <summary>
/// Thread-safe bounded TTL deduplicator (default 30 min TTL, max 500 entries)
/// used to prevent echo notifications or duplicate downloads for items sent or already handled.
/// </summary>
public sealed class EchoDeduplicator
{
    public static readonly TimeSpan DefaultTtl = TimeSpan.FromMinutes(30);
    public const int DefaultMaxEntries = 500;

    private readonly TimeSpan _ttl;
    private readonly int _maxEntries;
    private readonly Func<DateTimeOffset> _clock;
    private readonly object _sync = new();
    private readonly Dictionary<string, LinkedListNode<(string Id, DateTimeOffset ExpiresAt)>> _map = new(StringComparer.Ordinal);
    private readonly LinkedList<(string Id, DateTimeOffset ExpiresAt)> _order = new();

    public EchoDeduplicator(
        TimeSpan? ttl = null,
        int maxEntries = DefaultMaxEntries,
        Func<DateTimeOffset>? clock = null)
    {
        if (maxEntries <= 0) throw new ArgumentOutOfRangeException(nameof(maxEntries));
        _ttl = ttl ?? DefaultTtl;
        if (_ttl <= TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(ttl));
        _maxEntries = maxEntries;
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    public int Count
    {
        get
        {
            lock (_sync)
            {
                PruneExpiredLocked(_clock());
                return _map.Count;
            }
        }
    }

    /// <summary>
    /// Marks the item ID as seen. Returns true if this is the first time seeing it within the TTL window,
    /// or false if it was already recorded (duplicate / echo).
    /// </summary>
    public bool TryMarkSeen(string itemId)
    {
        if (string.IsNullOrWhiteSpace(itemId))
        {
            return false;
        }

        lock (_sync)
        {
            var now = _clock();
            PruneExpiredLocked(now);

            if (_map.ContainsKey(itemId))
            {
                return false;
            }

            AddLocked(itemId, now + _ttl);
            return true;
        }
    }

    /// <summary>
    /// Unconditionally records or refreshes the item ID in the dedup window.
    /// </summary>
    public void Remember(string itemId)
    {
        if (string.IsNullOrWhiteSpace(itemId))
        {
            return;
        }

        lock (_sync)
        {
            var now = _clock();
            PruneExpiredLocked(now);

            if (_map.TryGetValue(itemId, out var existing))
            {
                _order.Remove(existing);
                _map.Remove(itemId);
            }

            AddLocked(itemId, now + _ttl);
        }
    }

    public bool Contains(string itemId)
    {
        if (string.IsNullOrWhiteSpace(itemId))
        {
            return false;
        }

        lock (_sync)
        {
            PruneExpiredLocked(_clock());
            return _map.ContainsKey(itemId);
        }
    }

    public void Clear()
    {
        lock (_sync)
        {
            _map.Clear();
            _order.Clear();
        }
    }

    private void AddLocked(string itemId, DateTimeOffset expiresAt)
    {
        var node = _order.AddLast((itemId, expiresAt));
        _map[itemId] = node;

        while (_map.Count > _maxEntries && _order.First is not null)
        {
            var oldest = _order.First;
            _order.RemoveFirst();
            _map.Remove(oldest.Value.Id);
        }
    }

    private void PruneExpiredLocked(DateTimeOffset now)
    {
        while (_order.First is not null && _order.First.Value.ExpiresAt <= now)
        {
            var expired = _order.First;
            _order.RemoveFirst();
            _map.Remove(expired.Value.Id);
        }
    }
}
