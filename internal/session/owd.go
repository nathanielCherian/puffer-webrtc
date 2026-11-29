package session

import (
	"encoding/binary"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"

	"puffer-webrtc-v2/internal/logs"
)

// One-way delay over the "owd" DataChannel, which the browser opens unordered
// and unreliable (maxRetransmits 0) so it behaves like UDP on the same
// ICE/DTLS path as the media. The server sends a beacon every interval with its
// send time; the browser pings, the server echoes with its receive and send
// times, and the browser estimates the clock offset NTP-style from the
// lowest-RTT ping. Both directions are then computed in the browser:
//
//	server->client:  beacon receive time + offset - beacon send time
//	client->server:  ping t2 - (t1 + offset)
//
// With --owd-up-interval (on by default) the browser also sends beacons of its
// own at that interval, each with its send time and the clock offset it is
// using, and the server computes and logs the client->server delay of every
// one (owd.jsonl, kind "beacon"):
//
//	client->server:  beacon receive time - (beacon send time + offset)
//
// Wire format (big-endian; server times are Unix microseconds):
//
//	beacon  [0]=1  [1:5] seq u32  [5:13] tSend i64   [13:] zero padding
//	ping    [0]=2  [1:5] id u32   [5:13] t1 f64 (browser ms)
//	pong    [0]=3  [1:5] id u32   [5:13] t1 f64 (echoed)  [13:21] t2 i64 (ping received)  [21:29] t3 i64 (pong sent)
//	beacon↑ [0]=4  [1:5] seq u32  [5:13] tSend f64 (browser ms)  [13:21] offset f64 (server − browser ms; NaN before the first sync)  [21:] zero padding
const (
	owdTypeBeacon   = 1
	owdTypePing     = 2
	owdTypePong     = 3
	owdTypeUpBeacon = 4

	owdBeaconHeaderLen = 13
	owdUpBeaconMinLen  = 21
	owdPingLen         = 13
	owdPongLen         = 29
	owdMaxSize         = 1100
)

type owdState struct {
	beaconsSent   atomic.Int64
	beaconsDroppd atomic.Int64 // skipped because the channel was backed up
	pings         atomic.Int64

	// Browser->server beacons (--owd-up-interval).
	upMu        sync.Mutex
	upReceived  int64
	upReordered int64
	upFirstSeq  uint32
	upMaxSeq    uint32
	upLastMs    *float64 // delay of the latest one; nil until the browser has a clock offset
}

func (o *owdState) snapshot() map[string]any {
	m := map[string]any{"beaconsSent": o.beaconsSent.Load(), "beaconsDropped": o.beaconsDroppd.Load(), "pingsAnswered": o.pings.Load()}
	o.upMu.Lock()
	defer o.upMu.Unlock()
	if o.upReceived > 0 {
		lost := int64(o.upMaxSeq-o.upFirstSeq) + 1 - o.upReceived
		if lost < 0 {
			lost = 0
		}
		m["upBeaconsReceived"], m["upBeaconsLost"], m["upBeaconsReordered"], m["upLastMs"] = o.upReceived, lost, o.upReordered, o.upLastMs
	}
	return m
}

func appendBeacon(b []byte, seq uint32, tSend time.Time, size int) []byte {
	b = append(b, owdTypeBeacon)
	b = binary.BigEndian.AppendUint32(b, seq)
	b = binary.BigEndian.AppendUint64(b, uint64(tSend.UnixMicro()))
	for len(b) < size {
		b = append(b, 0)
	}
	return b
}

// owdBeaconLoop sends a timestamped datagram every interval until the session ends.
func (s *Session) owdBeaconLoop(dc *webrtc.DataChannel) {
	size := s.cfg.OWDSize
	if size < owdBeaconHeaderLen {
		size = owdBeaconHeaderLen
	}
	if size > owdMaxSize {
		size = owdMaxSize
	}
	s.log.Log("owd", "start", map[string]any{
		"intervalMs": float64(s.cfg.OWDInterval.Microseconds()) / 1000, "beaconBytes": size,
		"upIntervalMs": float64(s.cfg.OWDUpInterval.Microseconds()) / 1000,
	})
	ticker := time.NewTicker(s.cfg.OWDInterval)
	defer ticker.Stop()
	buf := make([]byte, 0, owdMaxSize)
	var seq uint32
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
		if dc.ReadyState() != webrtc.DataChannelStateOpen {
			return
		}
		// Never queue beacons behind each other: a backed-up SCTP send buffer
		// would turn into fake delay. Skip the tick instead (and count it).
		if dc.BufferedAmount() > 4*uint64(size) {
			s.owd.beaconsDroppd.Add(1)
			continue
		}
		if err := dc.Send(appendBeacon(buf[:0], seq, time.Now(), size)); err != nil {
			return
		}
		s.owd.beaconsSent.Add(1)
		seq++
	}
}

// onOwdMessage answers a ping with the server's receive and send times and
// logs it (owd.jsonl, kind "ping"); a browser beacon is only logged.
func (s *Session) onOwdMessage(dc *webrtc.DataChannel, p []byte) {
	received := time.Now()
	if len(p) >= owdUpBeaconMinLen && p[0] == owdTypeUpBeacon {
		s.onOwdUpBeacon(received, p)
		return
	}
	if len(p) < owdPingLen || p[0] != owdTypePing {
		return
	}
	id := binary.BigEndian.Uint32(p[1:5])
	t1 := math.Float64frombits(binary.BigEndian.Uint64(p[5:13]))
	b := make([]byte, 0, owdPongLen)
	b = append(b, owdTypePong)
	b = append(b, p[1:13]...)
	b = binary.BigEndian.AppendUint64(b, uint64(received.UnixMicro()))
	now := time.Now()
	b = binary.BigEndian.AppendUint64(b, uint64(now.UnixMicro()))
	_ = dc.Send(b)
	s.owd.pings.Add(1)
	s.log.LogAt("owd", received, "ping", map[string]any{"id": id, "t1": t1, "t2": logs.Ms(received), "t3": logs.Ms(now)})
}

// onOwdUpBeacon logs one browser->server beacon (owd.jsonl, kind "beacon").
// owdMs uses the browser's offset estimate at send time, which is logged with
// it (offsetMs) so the delay can be recomputed with another offset model.
func (s *Session) onOwdUpBeacon(received time.Time, p []byte) {
	finite := func(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
	seq := binary.BigEndian.Uint32(p[1:5])
	tSend := math.Float64frombits(binary.BigEndian.Uint64(p[5:13]))
	offset := math.Float64frombits(binary.BigEndian.Uint64(p[13:21]))
	if !finite(tSend) {
		return
	}
	tRecv := logs.Ms(received)
	var offsetMs, owdMs *float64
	if finite(offset) {
		d := tRecv - (tSend + offset)
		offsetMs, owdMs = &offset, &d
	}
	o := &s.owd
	o.upMu.Lock()
	switch {
	case o.upReceived == 0:
		o.upFirstSeq, o.upMaxSeq = seq, seq
	case seq < o.upMaxSeq:
		o.upReordered++
	default:
		o.upMaxSeq = seq
	}
	o.upReceived++
	o.upLastMs = owdMs
	o.upMu.Unlock()
	s.log.LogAt("owd", received, "beacon", map[string]any{"seq": seq, "tSend": tSend, "tRecv": tRecv, "offsetMs": offsetMs, "owdMs": owdMs, "size": len(p)})
}
