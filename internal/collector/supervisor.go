package collector

import (
	"context"
	"log/slog"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"weibogroup/internal/pgnotify"
	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

type workerHandle struct {
	generation int
	canceled   bool
	cancel     context.CancelFunc
	done       chan struct{}
}

// WorkerRestartDelay computes bounded exponential backoff after an unexpected worker crash.
func WorkerRestartDelay(err error, attempts int, base time.Duration) time.Duration {
	if base <= 0 {
		base = 5 * time.Second
	}
	out := OutcomeFromError(err, false)
	floor := base
	if out == OutcomeRisk || out == OutcomeRateLimit {
		if floor < 60*time.Second {
			floor = 60 * time.Second
		}
	}
	d := time.Duration(float64(floor) * math.Pow(2, float64(min(6, attempts))))
	if d > 300*time.Second {
		return 300 * time.Second
	}
	return d
}

// AccountSupervisor keeps one crash-recovery goroutine per enabled database account.
type AccountSupervisor struct {
	mu        sync.Mutex
	rootCtx   context.Context
	desired   func(context.Context) ([]RuntimeAccount, error)
	runWorker func(context.Context, RuntimeAccount) (AccountRunOutcome, error)
	baseDelay time.Duration
	log       *slog.Logger
	workers   map[string]*workerHandle
	stopping  bool
}

func NewAccountSupervisor(
	ctx context.Context,
	desired func(context.Context) ([]RuntimeAccount, error),
	runWorker func(context.Context, RuntimeAccount) (AccountRunOutcome, error),
	baseDelay time.Duration,
	log *slog.Logger,
) *AccountSupervisor {
	return &AccountSupervisor{
		rootCtx:   ctx,
		desired:   desired,
		runWorker: runWorker,
		baseDelay: baseDelay,
		log:       log,
		workers:   make(map[string]*workerHandle),
	}
}

func (s *AccountSupervisor) startWorkerLocked(acc RuntimeAccount) {
	key := acc.ConfigID
	if key == "" {
		key = acc.ID
	}
	wctx, cancel := context.WithCancel(s.rootCtx)
	h := &workerHandle{
		generation: acc.SessionGeneration,
		cancel:     cancel,
		done:       make(chan struct{}),
	}
	s.workers[key] = h

	go func() {
		defer close(h.done)
		defer func() {
			s.mu.Lock()
			if s.workers[key] == h {
				delete(s.workers, key)
			}
			s.mu.Unlock()
		}()
		attempts := 0
		for wctx.Err() == nil {
			_, err := s.runWorker(wctx, acc)
			if err == nil {
				return
			}
			s.log.Error("account worker crashed — restarting", "account", acc.ID, "err", err.Error())
			if wctx.Err() != nil {
				return
			}
			delay := WorkerRestartDelay(err, attempts, s.baseDelay)
			attempts++
			if !weiboclient.SleepContext(wctx, delay) {
				return
			}
		}
	}()
}

func (s *AccountSupervisor) Reconcile(ctx context.Context) {
	s.mu.Lock()
	if s.stopping || ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	accounts, err := s.desired(ctx)
	if err != nil {
		s.log.Warn("supervisor reconcile failed to load accounts", "err", err.Error())
		return
	}

	wanted := make(map[string]struct{}, len(accounts))
	for _, acc := range accounts {
		key := acc.ConfigID
		if key == "" {
			key = acc.ID
		}
		wanted[key] = struct{}{}

		s.mu.Lock()
		old, hasOld := s.workers[key]
		var waitDone chan struct{}
		if hasOld && (old.canceled || old.generation != acc.SessionGeneration) {
			old.canceled = true
			old.cancel()
			waitDone = old.done
		}
		s.mu.Unlock()

		if waitDone != nil {
			<-waitDone
		}

		s.mu.Lock()
		if _, stillHas := s.workers[key]; !stillHas && !s.stopping && ctx.Err() == nil {
			s.log.Info("supervisor starting account worker", "account", acc.ID, "key", key)
			s.startWorkerLocked(acc)
		}
		s.mu.Unlock()
	}

	s.mu.Lock()
	for key, h := range s.workers {
		if _, ok := wanted[key]; !ok {
			s.log.Info("supervisor stopping account worker (no longer enabled)", "key", key)
			h.canceled = true
			h.cancel()
		}
	}
	s.mu.Unlock()
}

func (s *AccountSupervisor) StopAll() {
	s.mu.Lock()
	s.stopping = true
	handles := make([]*workerHandle, 0, len(s.workers))
	for _, h := range s.workers {
		h.cancel()
		handles = append(handles, h)
	}
	s.mu.Unlock()
	for _, h := range handles {
		<-h.done
	}
}

type RunOptions struct {
	Once           bool
	SessionFactory func() *weiboclient.Session
}

// Run executes the standalone pure-Go collector in either one-shot or persistent daemon mode.
func Run(ctx context.Context, store *Store, bus *realtime.Bus, cfg workerconfig.Application, opts RunOptions, log *slog.Logger) ([]OneShotResult, error) {
	var ruleVersion atomic.Uint64
	deps := WorkerDeps{
		Store:          store,
		Bus:            bus,
		Cfg:            cfg,
		SessionFactory: opts.SessionFactory,
		RuleVersion:    &ruleVersion,
		Log:            log,
	}

	if opts.Once {
		deps.Cfg.RealtimeEnabled = false
		accounts, err := store.ListEnabledAccounts(ctx, false)
		if err != nil {
			return nil, err
		}
		if len(accounts) == 0 {
			log.Warn("no enabled accounts found in database; nothing to collect in --once mode")
			return nil, nil
		}
		results := make([]OneShotResult, 0, len(accounts))
		for _, acc := range accounts {
			var outcome AccountRunOutcome
			if ctx.Err() != nil {
				outcome = OutcomeInterrupted
			} else {
				o, rerr := RunAccountWorker(ctx, deps, acc, true)
				if rerr != nil && o == "" {
					outcome = OutcomeFailed
				} else {
					outcome = o
				}
				if rerr != nil {
					log.Warn("one-shot account failed", "accountId", acc.ID, "err", rerr.Error())
				}
			}
			log.Info("one-shot account result", "accountId", acc.ID, "outcome", outcome)
			results = append(results, OneShotResult{AccountID: acc.ID, Outcome: outcome})
		}
		return results, nil
	}

	// Optional pg_notify invalidation for monitor-rule-aware group prioritization.
	var ruleNotifyWG sync.WaitGroup
	var closeRuleNotify func()
	if cfg.DatabaseURL != "" {
		wakeRules, closeFn := pgnotify.Listen(ctx, cfg.DatabaseURL, "collector", pgnotify.ChannelMonitorRules)
		closeRuleNotify = closeFn
		ruleNotifyWG.Add(1)
		go func() {
			defer ruleNotifyWG.Done()
			for {
				select {
				case <-ctx.Done():
					return
				case <-wakeRules:
					ruleVersion.Add(1)
				}
			}
		}()
	}

	// Background quote resolution loop.
	var repairWG sync.WaitGroup
	repairCtx, cancelRepairs := context.WithCancel(ctx)
	repairWG.Add(1)
	go func() {
		defer repairWG.Done()
		runQuoteRepairTick := func() {
			start := time.Now()
			for batchIdx := 0; batchIdx < 8; batchIdx++ {
				if repairCtx.Err() != nil || time.Since(start) > 8*time.Second {
					return
				}
				repaired, deferred, rerr := store.RunQuoteRepairBatch(repairCtx, 50, 1500)
				if rerr != nil {
					if repairCtx.Err() == nil {
						log.Error("quote repair loop failed", "err", rerr.Error())
					}
					return
				}
				if repaired == 0 || deferred > 0 {
					return
				}
			}
		}
		// Yield briefly on startup so account restore and WebIM connection do not
		// contend with initial quote-repair DB scans.
		if !weiboclient.SleepContext(repairCtx, 5*time.Second) {
			return
		}
		runQuoteRepairTick()
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-repairCtx.Done():
				return
			case <-ticker.C:
				runQuoteRepairTick()
			}
		}
	}()

	supervisor := NewAccountSupervisor(
		ctx,
		func(c context.Context) ([]RuntimeAccount, error) {
			return store.ListEnabledAccounts(c, true)
		},
		func(c context.Context, acc RuntimeAccount) (AccountRunOutcome, error) {
			return RunAccountWorker(c, deps, acc, false)
		},
		5*time.Second,
		log,
	)

	supervisor.Reconcile(ctx)

	var onboardingWG sync.WaitGroup
	onboardingWG.Add(1)
	go func() {
		defer onboardingWG.Done()
		RunOnboardingLoop(ctx, store, cfg, opts.SessionFactory, func(c context.Context, _ string) {
			supervisor.Reconcile(c)
		}, log.With("module", "onboarding"))
	}()

	reconcileTicker := time.NewTicker(15 * time.Second)
	defer reconcileTicker.Stop()
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
		case <-reconcileTicker.C:
			supervisor.Reconcile(ctx)
		}
	}

	supervisor.StopAll()
	onboardingWG.Wait()
	if closeRuleNotify != nil {
		closeRuleNotify()
	}
	ruleNotifyWG.Wait()
	cancelRepairs()
	repairWG.Wait()
	return nil, nil
}
