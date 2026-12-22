package collector

import (
	"context"
	"errors"
	"math"
	"math/rand/v2"
	"sync"
	"time"

	"weibogroup/internal/weiboclient"
)

type GovernorMode string

const (
	GovernorObserve GovernorMode = "observe"
	GovernorEnforce GovernorMode = "enforce"
)

type RequestClass string

const (
	ClassLatest  RequestClass = "latest"
	ClassCommand RequestClass = "command"
	ClassJob     RequestClass = "job"
)

type BreakerState string

const (
	BreakerClosed   BreakerState = "closed"
	BreakerOpen     BreakerState = "open"
	BreakerHalfOpen BreakerState = "half-open"
)

type Outcome string

const (
	OutcomeOK        Outcome = "ok"
	OutcomeAuth      Outcome = "auth"
	OutcomeRateLimit Outcome = "rate-limit"
	OutcomeRisk      Outcome = "risk"
	OutcomeTransient Outcome = "transient"
)

var (
	ErrGovernorPaused  = errors.New("weibo acquisition paused by governor")
	ErrGovernorAborted = errors.New("weibo acquisition aborted")
)

type GovernorOptions struct {
	Mode           GovernorMode
	Burst          int
	RefillInterval time.Duration
	LatestHeadroom int
	CooldownBase   time.Duration
	CooldownMax    time.Duration
	JitterRatio    float64
	Now            func() time.Time
	ShouldStop     func() bool
}

type GovernorSnapshot struct {
	SessionStatus   string                           `json:"sessionStatus"`
	BreakerState    BreakerState                     `json:"breakerState"`
	RequestsLastMin int                              `json:"requestsLastMin"`
	Counters        map[RequestClass]map[Outcome]int `json:"counters"`
	Metrics         GovernorMetrics                  `json:"metrics"`
}

type GovernorMetrics struct {
	PagesPersisted        int   `json:"pagesPersisted"`
	MessagesSaved         int   `json:"messagesSaved"`
	BreakerTrips          int   `json:"breakerTrips"`
	CommandsFinished      int   `json:"commandsFinished"`
	CommandLatencyMsTotal int64 `json:"commandLatencyMsTotal"`
}

type RecoveryToken struct {
	id uint64
}

// AccountSessionGovernor coordinates token-bucket pacing, circuit-breaking, and
// malformed-probe recovery state for one Weibo account.
type AccountSessionGovernor struct {
	mu             sync.Mutex
	mode           GovernorMode
	capacity       float64
	refillInterval time.Duration
	latestHeadroom float64
	cooldownBase   time.Duration
	cooldownMax    time.Duration
	jitterRatio    float64
	now            func() time.Time
	shouldStop     func() bool
	tokens         float64
	lastRefillAt   time.Time
	breaker        BreakerState
	status         string
	cooldownUntil  time.Time
	degradedUntil  time.Time
	rateLimitUntil time.Time
	breakerTrips   int
	nextTokenID    uint64
	recoveryToken  *RecoveryToken
	requestTimes   []time.Time
	counters       map[RequestClass]map[Outcome]int
	metrics        GovernorMetrics
}

func NewGovernor(opts GovernorOptions) *AccountSessionGovernor {
	mode := opts.Mode
	if mode == "" {
		mode = GovernorObserve
	}
	capVal := opts.Burst
	if capVal < 1 {
		capVal = 3
	}
	refill := opts.RefillInterval
	if refill <= 0 {
		refill = 2 * time.Second
	}
	headroom := opts.LatestHeadroom
	if headroom == 0 && capVal > 1 {
		if capVal >= 3 {
			headroom = 2
		} else {
			headroom = 1
		}
	}
	if headroom > capVal-1 {
		headroom = capVal - 1
	}
	if headroom < 0 {
		headroom = 0
	}
	cdBase := opts.CooldownBase
	if cdBase <= 0 {
		cdBase = 30 * time.Second
	}
	cdMax := opts.CooldownMax
	if cdMax < cdBase {
		cdMax = 5 * time.Minute
	}
	jitter := opts.JitterRatio
	if jitter < 0 {
		jitter = 0.2
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &AccountSessionGovernor{
		mode:           mode,
		capacity:       float64(capVal),
		refillInterval: refill,
		latestHeadroom: float64(headroom),
		cooldownBase:   cdBase,
		cooldownMax:    cdMax,
		jitterRatio:    jitter,
		now:            nowFn,
		shouldStop:     opts.ShouldStop,
		tokens:         float64(capVal),
		lastRefillAt:   nowFn(),
		breaker:        BreakerClosed,
		status:         AccountStatusUnknown,
		counters: map[RequestClass]map[Outcome]int{
			ClassLatest:  {},
			ClassCommand: {},
			ClassJob:     {},
		},
	}
}

func (g *AccountSessionGovernor) effectiveInterval(now time.Time) time.Duration {
	if now.Before(g.rateLimitUntil) {
		return g.refillInterval * 2
	}
	return g.refillInterval
}

func (g *AccountSessionGovernor) refillLocked(now time.Time) {
	iv := g.effectiveInterval(now)
	if !now.After(g.lastRefillAt) || iv <= 0 {
		return
	}
	elapsed := now.Sub(g.lastRefillAt)
	g.tokens = math.Min(g.capacity, g.tokens+float64(elapsed)/float64(iv))
	g.lastRefillAt = now
}

func (g *AccountSessionGovernor) refreshBreakerLocked(now time.Time) {
	if g.breaker == BreakerOpen && g.status != AccountStatusNeedsLogin && !now.Before(g.cooldownUntil) {
		g.breaker = BreakerHalfOpen
	}
	if g.status == AccountStatusDegraded && !now.Before(g.degradedUntil) && g.breaker == BreakerClosed {
		g.status = AccountStatusActive
	}
}

func (g *AccountSessionGovernor) SessionStatus() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refreshBreakerLocked(g.now())
	return g.status
}

func (g *AccountSessionGovernor) BreakerState() BreakerState {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.refreshBreakerLocked(g.now())
	return g.breaker
}

func (g *AccountSessionGovernor) SetSessionStatus(status string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.status = status
	if status == AccountStatusActive || status == AccountStatusNeedsLogin {
		g.recoveryToken = nil
	}
	if status == AccountStatusActive {
		g.breaker = BreakerClosed
		g.cooldownUntil = time.Time{}
		g.degradedUntil = time.Time{}
		g.breakerTrips = 0
	}
}

func (g *AccountSessionGovernor) ShouldPauseBackgroundWork() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.refreshBreakerLocked(now)
	return g.mode == GovernorEnforce && (g.status == AccountStatusNeedsLogin || g.breaker != BreakerClosed)
}

// ShouldPauseRealtimeStream returns true only when the account requires re-login
// (auth failure), allowing push-only WebIM ingestion to continue uninterrupted
// while REST rate-limit or risk circuit breakers cool down.
func (g *AccountSessionGovernor) ShouldPauseRealtimeStream() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.refreshBreakerLocked(now)
	return g.mode == GovernorEnforce && g.status == AccountStatusNeedsLogin
}

func (g *AccountSessionGovernor) ShouldProbe() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.refreshBreakerLocked(now)
	return g.mode == GovernorEnforce && g.status != AccountStatusNeedsLogin && g.breaker == BreakerHalfOpen
}

func (g *AccountSessionGovernor) QueuePacingMultiplier() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.now().Before(g.rateLimitUntil) {
		return 2
	}
	return 1
}

func (g *AccountSessionGovernor) trimRequestTimesLocked(now time.Time) {
	cutoff := now.Add(-time.Minute)
	i := 0
	for i < len(g.requestTimes) && g.requestTimes[i].Before(cutoff) {
		i++
	}
	if i > 0 {
		remaining := copy(g.requestTimes, g.requestTimes[i:])
		clear(g.requestTimes[remaining:])
		g.requestTimes = g.requestTimes[:remaining]
	}
}

func (g *AccountSessionGovernor) Acquire(ctx context.Context, class RequestClass) error {
	for {
		if ctx.Err() != nil || (g.shouldStop != nil && g.shouldStop()) {
			return ErrGovernorAborted
		}
		g.mu.Lock()
		now := g.now()
		g.refreshBreakerLocked(now)
		g.refillLocked(now)
		if g.mode == GovernorEnforce {
			if g.status == AccountStatusNeedsLogin || g.breaker == BreakerOpen {
				g.mu.Unlock()
				return ErrGovernorPaused
			}
			if g.breaker == BreakerHalfOpen && class == ClassJob {
				g.mu.Unlock()
				return ErrGovernorPaused
			}
		}
		reserve := 0.0
		if class != ClassLatest {
			reserve = g.latestHeadroom
		}
		available := g.tokens - reserve
		if available >= 1.0 {
			g.tokens -= 1.0
			g.requestTimes = append(g.requestTimes, now)
			g.trimRequestTimesLocked(now)
			g.mu.Unlock()
			return nil
		}
		waitDur := time.Duration(math.Ceil((1.0 - available) * float64(g.effectiveInterval(now))))
		if waitDur < 10*time.Millisecond {
			waitDur = 10 * time.Millisecond
		}
		g.mu.Unlock()

		t := time.NewTimer(waitDur)
		select {
		case <-ctx.Done():
			t.Stop()
			return ErrGovernorAborted
		case <-t.C:
		}
	}
}

func (g *AccountSessionGovernor) Execute(ctx context.Context, class RequestClass, fn func() error, malformedIsTransient bool) error {
	if err := g.Acquire(ctx, class); err != nil {
		return err
	}
	err := fn()
	if err == nil {
		g.RecordOutcome(class, OutcomeOK)
		return nil
	}
	g.RecordError(class, err, malformedIsTransient)
	return err
}

func (g *AccountSessionGovernor) ExecuteProbe(ctx context.Context, fn func() error) error {
	if err := g.Acquire(ctx, ClassLatest); err != nil {
		return err
	}
	err := fn()
	if err == nil {
		g.RecordProbeSuccess()
		return nil
	}
	g.RecordProbeError(err)
	return err
}

func (g *AccountSessionGovernor) RecordError(class RequestClass, err error, malformedIsTransient bool) {
	out := OutcomeFromError(err, malformedIsTransient)
	g.RecordOutcome(class, out)
}

func (g *AccountSessionGovernor) RecordProbeError(err error) {
	out := ProbeOutcomeFromError(err)
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.recoveryToken = nil
	g.counters[ClassLatest][out]++
	if out == OutcomeAuth {
		g.status = AccountStatusNeedsLogin
		g.breaker = BreakerOpen
		g.cooldownUntil = now.Add(g.cooldownMax)
		return
	}
	if g.status == AccountStatusNeedsLogin {
		g.breaker = BreakerOpen
		g.cooldownUntil = now.Add(g.cooldownMax)
		return
	}
	if out == OutcomeRisk {
		g.status = AccountStatusDegraded
		g.degradedUntil = now.Add(g.cooldownMax)
		g.tripBreakerLocked(now)
		return
	}
	if errors.Is(err, weiboclient.ErrMalformed) {
		// Malformed probe responses leave the breaker half-open and the session degraded so
		// recoverMalformedProbe can claim a recovery token immediately and run HTTP cookie recovery.
		g.breaker = BreakerHalfOpen
		g.status = AccountStatusDegraded
		g.degradedUntil = now.Add(g.cooldownBase)
		g.cooldownUntil = time.Time{}
		return
	}
	if out == OutcomeRateLimit {
		rl := now.Add(g.cooldownBase)
		if rl.After(g.rateLimitUntil) {
			g.rateLimitUntil = rl
		}
	}
	g.status = AccountStatusDegraded
	g.degradedUntil = now.Add(g.cooldownBase)
	g.tripBreakerLocked(now)
}

func (g *AccountSessionGovernor) RecordProbeSuccess() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.recoveryToken = nil
	g.counters[ClassLatest][OutcomeOK]++
	g.breaker = BreakerClosed
	g.cooldownUntil = time.Time{}
	g.degradedUntil = time.Time{}
	g.breakerTrips = 0
	g.status = AccountStatusActive
}

func (g *AccountSessionGovernor) RecordOutcome(class RequestClass, outcome Outcome) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.counters[class][outcome]++
	if outcome != OutcomeOK && g.recoveryToken != nil {
		g.recoveryToken = nil
	}
	switch outcome {
	case OutcomeOK:
		if g.breaker == BreakerHalfOpen {
			g.breaker = BreakerClosed
			g.cooldownUntil = time.Time{}
			g.degradedUntil = time.Time{}
			g.breakerTrips = 0
			g.status = AccountStatusActive
		} else if g.status == AccountStatusUnknown {
			g.status = AccountStatusActive
		}
	case OutcomeRateLimit:
		g.rateLimitUntil = now.Add(g.cooldownBase)
		g.status = AccountStatusDegraded
		g.degradedUntil = now.Add(g.cooldownBase)
		g.tripBreakerLocked(now)
	case OutcomeRisk:
		g.status = AccountStatusDegraded
		g.degradedUntil = now.Add(g.cooldownMax)
		g.tripBreakerLocked(now)
	case OutcomeAuth:
		// Needs probe verification before latching needs-login unless probe itself fails auth.
		if g.status != AccountStatusNeedsLogin {
			g.status = AccountStatusDegraded
			g.degradedUntil = now.Add(g.cooldownMax)
		}
		g.tripBreakerLocked(now)
	}
}

func (g *AccountSessionGovernor) tripBreakerLocked(now time.Time) {
	g.breaker = BreakerOpen
	g.breakerTrips++
	g.metrics.BreakerTrips++
	exp := math.Min(6, float64(max(0, g.breakerTrips-1)))
	delay := time.Duration(float64(g.cooldownBase) * math.Pow(2, exp))
	if delay > g.cooldownMax {
		delay = g.cooldownMax
	}
	if g.jitterRatio > 0 {
		factor := 1 + (rand.Float64()*2-1)*g.jitterRatio
		delay = time.Duration(float64(delay) * math.Max(0.1, factor))
	}
	if g.mode == GovernorObserve {
		g.breaker = BreakerClosed
		return
	}
	g.cooldownUntil = now.Add(delay)
}

func (g *AccountSessionGovernor) BeginSessionRecovery() *RecoveryToken {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.refreshBreakerLocked(now)
	if g.mode != GovernorEnforce || g.status == AccountStatusNeedsLogin || g.breaker != BreakerHalfOpen || g.recoveryToken != nil {
		return nil
	}
	g.nextTokenID++
	tok := &RecoveryToken{id: g.nextTokenID}
	g.recoveryToken = tok
	g.breaker = BreakerOpen
	g.cooldownUntil = now.Add(g.cooldownMax)
	return tok
}

func (g *AccountSessionGovernor) RecoverSession(tok *RecoveryToken) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if tok == nil || g.recoveryToken == nil || g.recoveryToken.id != tok.id {
		return false
	}
	g.recoveryToken = nil
	g.breaker = BreakerClosed
	g.cooldownUntil = time.Time{}
	g.degradedUntil = time.Time{}
	g.breakerTrips = 0
	g.status = AccountStatusActive
	return true
}

func (g *AccountSessionGovernor) RecordProbeRecoveryFailure(tok *RecoveryToken) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if tok == nil || g.recoveryToken == nil || g.recoveryToken.id != tok.id {
		return
	}
	g.recoveryToken = nil
	g.status = AccountStatusDegraded
	g.tripBreakerLocked(g.now())
}

func (g *AccountSessionGovernor) RecordConfirmedAuthFailure() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.recoveryToken = nil
	g.status = AccountStatusNeedsLogin
	g.tripBreakerLocked(g.now())
}

func (g *AccountSessionGovernor) RecordExternalRequests(count int) {
	if count <= 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.trimRequestTimesLocked(now)
	for i := 0; i < count; i++ {
		g.requestTimes = append(g.requestTimes, now)
	}
}

func (g *AccountSessionGovernor) RecordPagePersisted(saved int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.metrics.PagesPersisted++
	if saved > 0 {
		g.metrics.MessagesSaved += saved
	}
}

func (g *AccountSessionGovernor) RecordCommandFinished(latencyMs int64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.metrics.CommandsFinished++
	if latencyMs > 0 {
		g.metrics.CommandLatencyMsTotal += latencyMs
	}
}

func (g *AccountSessionGovernor) Snapshot() GovernorSnapshot {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	g.refreshBreakerLocked(now)
	g.trimRequestTimesLocked(now)
	reqLastMin := len(g.requestTimes)
	countersCopy := make(map[RequestClass]map[Outcome]int, len(g.counters))
	for cls, m := range g.counters {
		cm := make(map[Outcome]int, len(m))
		for k, v := range m {
			cm[k] = v
		}
		countersCopy[cls] = cm
	}
	return GovernorSnapshot{
		SessionStatus:   g.status,
		BreakerState:    g.breaker,
		RequestsLastMin: reqLastMin,
		Counters:        countersCopy,
		Metrics:         g.metrics,
	}
}

func OutcomeFromError(err error, malformedIsTransient bool) Outcome {
	if err == nil {
		return OutcomeOK
	}
	switch {
	case errors.Is(err, weiboclient.ErrAuth):
		return OutcomeAuth
	case errors.Is(err, weiboclient.ErrRisk):
		return OutcomeRisk
	case errors.Is(err, weiboclient.ErrRateLimit):
		return OutcomeRateLimit
	case errors.Is(err, weiboclient.ErrMalformed):
		if malformedIsTransient {
			return OutcomeTransient
		}
		return OutcomeRisk
	default:
		return OutcomeTransient
	}
}

func ProbeOutcomeFromError(err error) Outcome {
	if err == nil {
		return OutcomeOK
	}
	switch {
	case errors.Is(err, weiboclient.ErrAuth):
		return OutcomeAuth
	case errors.Is(err, weiboclient.ErrRisk):
		return OutcomeRisk
	case errors.Is(err, weiboclient.ErrRateLimit):
		return OutcomeRateLimit
	default:
		return OutcomeTransient
	}
}
