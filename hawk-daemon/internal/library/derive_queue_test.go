package library

import (
	"sync"
	"testing"
	"time"
)

func derivePending(q *deriveQueue) int {
	pending, _ := q.stats()
	return pending
}

func queuedDeriveJobs(q *deriveQueue) (foreground, background []deriveJob) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, job := range q.foreground {
		foreground = append(foreground, *job)
	}
	for _, job := range q.background {
		background = append(background, *job)
	}
	return foreground, background
}

func followupDeriveJobs(q *deriveQueue) map[string]deriveJob {
	q.mu.Lock()
	defer q.mu.Unlock()
	jobs := make(map[string]deriveJob, len(q.followups))
	for hash, job := range q.followups {
		jobs[hash] = *job
	}
	return jobs
}

func mustDequeueDerive(t *testing.T, q *deriveQueue) deriveJob {
	t.Helper()
	job, ok := q.dequeue()
	if !ok {
		t.Fatal("dequeue failed")
	}
	return job
}

func assertDeriveJob(t *testing.T, got deriveJob, hash string, force bool, priority derivePriority) {
	t.Helper()
	if got.Hash != hash || got.Force != force || got.priority != priority {
		t.Fatalf("job = %+v, want hash=%s force=%v priority=%d", got, hash, force, priority)
	}
}

func TestDeriveQueueAlwaysDequeuesForegroundFirst(t *testing.T) {
	q := newDeriveQueue(8)
	for _, item := range []struct {
		hash     string
		priority derivePriority
	}{
		{"bg-1", deriveBackground},
		{"bg-2", deriveBackground},
		{"fg-1", deriveForeground},
		{"bg-3", deriveBackground},
		{"fg-2", deriveForeground},
	} {
		if !q.enqueue(item.hash, false, item.priority) {
			t.Fatalf("enqueue %s rejected", item.hash)
		}
	}
	next := func(hash string, priority derivePriority) {
		t.Helper()
		job := mustDequeueDerive(t, q)
		assertDeriveJob(t, job, hash, false, priority)
		q.finish(hash)
	}
	next("fg-1", deriveForeground)
	// 出队期间新增的后台任务不能抢在已排队的前台任务之前。
	if !q.enqueue("bg-4", false, deriveBackground) {
		t.Fatal("enqueue bg-4 rejected")
	}
	next("fg-2", deriveForeground)
	next("bg-1", deriveBackground)
	// 后台任务运行期间到达的前台请求，应排到剩余后台任务之前。
	if !q.enqueue("fg-3", false, deriveForeground) {
		t.Fatal("enqueue fg-3 rejected")
	}
	next("fg-3", deriveForeground)
	next("bg-2", deriveBackground)
	next("bg-3", deriveBackground)
	next("bg-4", deriveBackground)
	if pending, active := q.stats(); pending != 0 || active != 0 {
		t.Fatalf("stats after drain = %d pending, %d active", pending, active)
	}
}

func TestDeriveQueuePromotesPendingBackgroundJob(t *testing.T) {
	q := newDeriveQueue(8)
	if !q.enqueue("bg-a", false, deriveBackground) ||
		!q.enqueue("bg-b", false, deriveBackground) ||
		!q.enqueue("forced", true, deriveBackground) {
		t.Fatal("unexpected enqueue rejection")
	}
	if q.enqueue("bg-b", false, deriveForeground) {
		t.Fatal("promotion must merge into the pending job")
	}
	if q.enqueue("bg-b", false, deriveBackground) {
		t.Fatal("background request must not enqueue a duplicate foreground job")
	}
	if q.enqueue("forced", false, deriveForeground) {
		t.Fatal("foreground request must merge into the pending force job")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 2 || len(background) != 1 {
		t.Fatalf("queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "bg-b", false, deriveForeground)
	assertDeriveJob(t, foreground[1], "forced", true, deriveForeground)
	assertDeriveJob(t, background[0], "bg-a", false, deriveBackground)
	if pending, active := q.stats(); pending != 3 || active != 0 {
		t.Fatalf("stats = %d pending, %d active", pending, active)
	}
	for _, want := range []deriveJob{
		{Hash: "bg-b", priority: deriveForeground},
		{Hash: "forced", Force: true, priority: deriveForeground},
		{Hash: "bg-a", priority: deriveBackground},
	} {
		got := mustDequeueDerive(t, q)
		assertDeriveJob(t, got, want.Hash, want.Force, want.priority)
		q.finish(got.Hash)
	}
}

func TestDeriveQueuePromoteOnlyExistingJob(t *testing.T) {
	q := newDeriveQueue(8)
	if q.promote("missing") {
		t.Fatal("promote must not create a job")
	}
	if pending, _ := q.stats(); pending != 0 {
		t.Fatalf("pending = %d", pending)
	}
	if !q.enqueue("pending", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	if !q.promote("pending") {
		t.Fatal("promote did not find the pending job")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "pending", false, deriveForeground)
	pendingJob := mustDequeueDerive(t, q)
	q.finish(pendingJob.Hash)

	if !q.enqueue("active", false, deriveBackground) {
		t.Fatal("active enqueue rejected")
	}
	job := mustDequeueDerive(t, q)
	if q.promote("active") {
		t.Fatal("promote must not create a followup for a running job")
	}
	if !q.enqueue("active", true, deriveBackground) {
		t.Fatal("force followup rejected")
	}
	if !q.promote("active") {
		t.Fatal("promote did not find the force followup")
	}
	followups := followupDeriveJobs(q)
	assertDeriveJob(t, followups["active"], "active", true, deriveForeground)
	q.finish(job.Hash)
	job = mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "active", true, deriveForeground)
	q.finish(job.Hash)
}

func TestDeriveQueueDedupesPendingAndUpgradesForce(t *testing.T) {
	q := newDeriveQueue(8)
	if !q.enqueue("a", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	if q.enqueue("a", false, deriveForeground) {
		t.Fatal("duplicate foreground request enqueued twice")
	}
	if q.enqueue("a", true, deriveBackground) {
		t.Fatal("force request enqueued duplicate")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "a", true, deriveForeground)
	if pending, active := q.stats(); pending != 1 || active != 0 {
		t.Fatalf("stats = %d pending, %d active", pending, active)
	}
	job := mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "a", true, deriveForeground)
	q.finish(job.Hash)
	if pending, active := q.stats(); pending != 0 || active != 0 {
		t.Fatalf("stats after finish = %d pending, %d active", pending, active)
	}
}

func TestDeriveQueueDefersForcedFollowupUntilActiveFinishes(t *testing.T) {
	q := newDeriveQueue(8)
	if !q.enqueue("active", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	job := mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "active", false, deriveBackground)
	if q.enqueue("active", false, deriveForeground) {
		t.Fatal("foreground request for an active non-force job must dedupe")
	}
	if pending, active := q.stats(); pending != 0 || active != 1 {
		t.Fatalf("stats while active = %d pending, %d active", pending, active)
	}
	if !q.enqueue("active", true, deriveBackground) {
		t.Fatal("force request while active must schedule a followup")
	}
	if q.enqueue("active", true, deriveForeground) {
		t.Fatal("duplicate force request must merge into the followup")
	}
	if q.enqueue("active", false, deriveForeground) {
		t.Fatal("foreground request must promote the followup, not enqueue another job")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 0 || len(background) != 0 {
		t.Fatalf("followup must not be dequeueable while active: foreground=%v background=%v", foreground, background)
	}
	followups := followupDeriveJobs(q)
	followup, ok := followups["active"]
	if !ok {
		t.Fatal("force followup missing")
	}
	assertDeriveJob(t, followup, "active", true, deriveForeground)
	if pending, active := q.stats(); pending != 1 || active != 1 {
		t.Fatalf("stats with followup = %d pending, %d active", pending, active)
	}
	q.finish("active")
	if pending, active := q.stats(); pending != 1 || active != 0 {
		t.Fatalf("stats after active finish = %d pending, %d active", pending, active)
	}
	foreground, background = queuedDeriveJobs(q)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("followup not promoted: foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "active", true, deriveForeground)
	job = mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "active", true, deriveForeground)
	q.finish(job.Hash)
	if pending, active := q.stats(); pending != 0 || active != 0 {
		t.Fatalf("stats after followup = %d pending, %d active", pending, active)
	}
}

func TestDeriveQueueCapacityEvictsBackgroundForForeground(t *testing.T) {
	q := newDeriveQueue(2)
	if !q.enqueue("bg-1", false, deriveBackground) || !q.enqueue("bg-2", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	if q.enqueue("bg-3", false, deriveBackground) {
		t.Fatal("background overflow must be rejected")
	}
	if !q.enqueue("fg-1", false, deriveForeground) {
		t.Fatal("foreground request must evict a queued background job at capacity")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 1 || len(background) != 1 {
		t.Fatalf("foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "fg-1", false, deriveForeground)
	assertDeriveJob(t, background[0], "bg-1", false, deriveBackground)
	if pending, _ := q.stats(); pending != 2 {
		t.Fatalf("pending = %d", pending)
	}
	if q.enqueue("bg-2", false, deriveBackground) {
		t.Fatal("queue must remain capped after foreground admission")
	}
	job := mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "fg-1", false, deriveForeground)
	q.finish(job.Hash)
	if !q.enqueue("bg-2", false, deriveBackground) {
		t.Fatal("evicted background job stayed stuck inflight")
	}
	if q.enqueue("bg-3", false, deriveBackground) {
		t.Fatal("queue must remain capped after refilling")
	}
	for _, hash := range []string{"bg-1", "bg-2"} {
		job := mustDequeueDerive(t, q)
		assertDeriveJob(t, job, hash, false, deriveBackground)
		q.finish(hash)
	}
}

func TestDeriveQueueRejectsForegroundWhenFullOfForeground(t *testing.T) {
	q := newDeriveQueue(1)
	if !q.enqueue("fg-1", false, deriveForeground) {
		t.Fatal("initial enqueue rejected")
	}
	if q.enqueue("fg-2", false, deriveForeground) {
		t.Fatal("foreground overflow must be rejected when no background job can be evicted")
	}
	if pending, _ := q.stats(); pending != 1 {
		t.Fatalf("pending = %d", pending)
	}
}

func TestDeriveQueueForceFollowupEvictsBackgroundAtCapacity(t *testing.T) {
	q := newDeriveQueue(2)
	if !q.enqueue("active", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	job := mustDequeueDerive(t, q)
	if !q.enqueue("bg-1", false, deriveBackground) || !q.enqueue("bg-2", false, deriveBackground) {
		t.Fatal("background enqueue rejected")
	}
	if q.enqueue("bg-3", false, deriveBackground) {
		t.Fatal("background overflow must be rejected")
	}
	if !q.enqueue("active", true, deriveBackground) {
		t.Fatal("force followup must be admitted at capacity by evicting background")
	}
	if pending, active := q.stats(); pending != 2 || active != 1 {
		t.Fatalf("stats with followup = %d pending, %d active", pending, active)
	}
	q.finish("active")
	job = mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "bg-1", false, deriveBackground)
	q.finish(job.Hash)
	job = mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "active", true, deriveBackground)
	q.finish(job.Hash)
	if !q.enqueue("bg-2", false, deriveBackground) {
		t.Fatal("evicted background job stayed stuck inflight")
	}
}

func TestDeriveQueueCapacityEvictsNewestNonForceBackground(t *testing.T) {
	q := newDeriveQueue(3)
	if !q.enqueue("bg-1", false, deriveBackground) ||
		!q.enqueue("bg-2", false, deriveBackground) ||
		!q.enqueue("forced-tail", true, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	if !q.enqueue("fg-1", false, deriveForeground) {
		t.Fatal("foreground request must evict a non-force background job")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 1 || len(background) != 2 {
		t.Fatalf("foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "fg-1", false, deriveForeground)
	assertDeriveJob(t, background[0], "bg-1", false, deriveBackground)
	assertDeriveJob(t, background[1], "forced-tail", true, deriveBackground)
	if q.enqueue("bg-2", false, deriveBackground) || q.enqueue("bg-3", false, deriveBackground) {
		t.Fatal("queue must remain capped")
	}
	for _, want := range []deriveJob{
		{Hash: "fg-1", priority: deriveForeground},
		{Hash: "bg-1", priority: deriveBackground},
		{Hash: "forced-tail", Force: true, priority: deriveBackground},
	} {
		job := mustDequeueDerive(t, q)
		assertDeriveJob(t, job, want.Hash, want.Force, want.priority)
		q.finish(job.Hash)
	}
	if !q.enqueue("bg-2", false, deriveBackground) {
		t.Fatal("evicted background job stayed stuck inflight")
	}
}

func TestDeriveQueueCapacityProtectsForceBackgroundJobs(t *testing.T) {
	q := newDeriveQueue(2)
	if !q.enqueue("forced-1", true, deriveBackground) || !q.enqueue("forced-2", true, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	if q.enqueue("fg-1", false, deriveForeground) {
		t.Fatal("foreground request must not evict forced background jobs")
	}
	if q.enqueue("forced-3", true, deriveBackground) {
		t.Fatal("force request must not evict queued forced background jobs")
	}
	if pending, active := q.stats(); pending != 2 || active != 0 {
		t.Fatalf("stats after rejected admission = %d pending, %d active", pending, active)
	}
	if q.enqueue("forced-2", false, deriveForeground) {
		t.Fatal("foreground promotion must merge into the existing pending force job")
	}
	foreground, background := queuedDeriveJobs(q)
	if len(foreground) != 1 || len(background) != 1 {
		t.Fatalf("foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], "forced-2", true, deriveForeground)
	assertDeriveJob(t, background[0], "forced-1", true, deriveBackground)
	for _, want := range []deriveJob{
		{Hash: "forced-2", Force: true, priority: deriveForeground},
		{Hash: "forced-1", Force: true, priority: deriveBackground},
	} {
		job := mustDequeueDerive(t, q)
		assertDeriveJob(t, job, want.Hash, true, want.priority)
		q.finish(want.Hash)
	}
}

func TestDeriveQueueForceFollowupDoesNotEvictForcedBackground(t *testing.T) {
	q := newDeriveQueue(2)
	if !q.enqueue("active", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	job := mustDequeueDerive(t, q)
	if !q.enqueue("forced-1", true, deriveBackground) || !q.enqueue("forced-2", true, deriveBackground) {
		t.Fatal("background enqueue rejected")
	}
	if q.enqueue("active", true, deriveBackground) {
		t.Fatal("force followup must not evict queued forced background jobs")
	}
	if pending, active := q.stats(); pending != 2 || active != 1 {
		t.Fatalf("stats with rejected followup = %d pending, %d active", pending, active)
	}
	q.finish(job.Hash)
	for _, hash := range []string{"forced-1", "forced-2"} {
		job := mustDequeueDerive(t, q)
		assertDeriveJob(t, job, hash, true, deriveBackground)
		q.finish(hash)
	}
	if pending, active := q.stats(); pending != 0 || active != 0 {
		t.Fatalf("stats after drain = %d pending, %d active", pending, active)
	}
}

func TestDeriveQueueCloseWakesWaiters(t *testing.T) {
	q := newDeriveQueue(4)
	const waiters = 3
	results := make(chan bool, waiters)
	var wg sync.WaitGroup
	for i := 0; i < waiters; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, ok := q.dequeue()
			results <- ok
		}()
	}
	time.Sleep(20 * time.Millisecond)
	q.close()
	q.close()
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("close did not wake waiting workers")
	}
	close(results)
	for ok := range results {
		if ok {
			t.Fatal("closed queue returned a job")
		}
	}
	if q.enqueue("after-close", false, deriveForeground) {
		t.Fatal("closed queue accepted an enqueue")
	}
	if _, ok := q.dequeue(); ok {
		t.Fatal("dequeue after close returned a job")
	}
}

func TestDeriveQueueCloseDropsPendingAndKeepsActive(t *testing.T) {
	q := newDeriveQueue(8)
	if !q.enqueue("running", false, deriveBackground) {
		t.Fatal("initial enqueue rejected")
	}
	job := mustDequeueDerive(t, q)
	assertDeriveJob(t, job, "running", false, deriveBackground)
	if !q.enqueue("waiting", false, deriveForeground) {
		t.Fatal("pending enqueue rejected")
	}
	if pending, active := q.stats(); pending != 1 || active != 1 {
		t.Fatalf("stats before close = %d pending, %d active", pending, active)
	}
	q.close()
	if pending, active := q.stats(); pending != 0 || active != 1 {
		t.Fatalf("stats after close = %d pending, %d active", pending, active)
	}
	q.finish(job.Hash)
	if pending, active := q.stats(); pending != 0 || active != 0 {
		t.Fatalf("stats after active finish = %d pending, %d active", pending, active)
	}
}
