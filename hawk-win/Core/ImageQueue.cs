namespace Hawk.Win.Core;

// 图片下载并发槽：原图优先；缩略图内部后进先出，新请求可跳过已经离屏的旧缩略图。
// 排队等待负责响应取消，槽位只由成功取得租约的请求占用。
internal sealed class ImageQueue
{
    public const int DefaultCapacity = 6;

    private readonly object sync = new();
    private readonly LinkedList<Waiter> waiting = new();
    private readonly int capacity;
    private int active;
    private long sequence;

    public ImageQueue(int capacity = DefaultCapacity)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(capacity);
        this.capacity = capacity;
    }

    public int Capacity => capacity;
    public int ActiveCount { get { lock (sync) return active; } }
    public int WaitingCount { get { lock (sync) return waiting.Count; } }

    public async ValueTask<IDisposable> EnterAsync(bool original, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();

        Waiter? waiter = null;
        IDisposable? lease = null;
        lock (sync)
        {
            if (active < capacity && waiting.Count == 0)
            {
                active++;
                lease = new Lease(this);
            }
            else
            {
                waiter = new Waiter(this, original ? 0 : 1, ++sequence, token);
                waiter.Node = waiting.AddLast(waiter);
                if (token.CanBeCanceled) waiter.Registration = token.Register(static state => ((Waiter)state!).Cancel(), waiter);
            }
        }

        if (waiter == null)
        {
            if (token.IsCancellationRequested)
            {
                lease!.Dispose();
                token.ThrowIfCancellationRequested();
            }
            return lease!;
        }

        try
        {
            await waiter.Completion.Task.ConfigureAwait(false);
        }
        finally
        {
            waiter.Registration.Dispose();
        }

        var acquired = new Lease(this);
        if (token.IsCancellationRequested)
        {
            acquired.Dispose();
            token.ThrowIfCancellationRequested();
        }
        return acquired;
    }

    private void Cancel(Waiter waiter)
    {
        lock (sync)
        {
            if (waiter.Granted || waiter.Canceled) return;
            waiter.Canceled = true;
            if (waiter.Node is { List: not null } node) waiting.Remove(node);
            waiter.Node = null;
            waiter.Completion.TrySetCanceled(waiter.Token);
        }
    }

    private void Release()
    {
        Waiter? next;
        lock (sync)
        {
            if (active <= 0) throw new InvalidOperationException("图片下载槽位重复释放。");
            active--;
            next = TakeBestLocked();
            if (next != null)
            {
                next.Granted = true;
                next.Node = null;
                active++;
            }
        }
        next?.Completion.TrySetResult();
    }

    private Waiter? TakeBestLocked()
    {
        Waiter? best = null;
        for (var node = waiting.First; node != null; node = node.Next)
        {
            var candidate = node.Value;
            if (!candidate.Canceled && (best == null || Better(candidate, best))) best = candidate;
        }
        if (best == null) return null;
        waiting.Remove(best.Node!);
        return best;
    }

    private static bool Better(Waiter a, Waiter b) =>
        a.Priority != b.Priority ? a.Priority < b.Priority
        : a.Priority == 0 ? a.Sequence < b.Sequence
        : a.Sequence > b.Sequence;

    private sealed class Waiter(ImageQueue owner, int priority, long sequence, CancellationToken token)
    {
        public int Priority { get; } = priority;
        public long Sequence { get; } = sequence;
        public CancellationToken Token { get; } = token;
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public LinkedListNode<Waiter>? Node;
        public CancellationTokenRegistration Registration;
        public bool Granted;
        public bool Canceled;

        public void Cancel() => owner.Cancel(this);
    }

    private sealed class Lease(ImageQueue owner) : IDisposable
    {
        private int disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) == 0) owner.Release();
        }
    }
}
