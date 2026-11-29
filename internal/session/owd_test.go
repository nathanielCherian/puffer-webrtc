package session

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"puffer-webrtc-v2/internal/logs"
)

func upBeacon(seq uint32, tSend, offset float64) []byte {
	b := []byte{owdTypeUpBeacon}
	b = binary.BigEndian.AppendUint32(b, seq)
	b = binary.BigEndian.AppendUint64(b, math.Float64bits(tSend))
	b = binary.BigEndian.AppendUint64(b, math.Float64bits(offset))
	return b
}

// Browser beacons are logged with the client→server delay computed from the
// offset they carry, and counted for loss and reordering.
func TestOwdUpBeacon(t *testing.T) {
	l, err := logs.NewSession(t.TempDir(), "test")
	if err != nil {
		t.Fatal(err)
	}
	s := &Session{log: l}
	// The browser clock runs 5 s behind the server's; each beacon left 30 ms ago.
	const offset = 5000.0
	send := func(seq uint32, off float64) {
		s.onOwdMessage(nil, upBeacon(seq, logs.Ms(time.Now())-offset-30, off))
	}
	send(10, math.NaN()) // before the first clock sync: no delay yet
	send(11, offset)
	send(13, offset)
	send(12, offset)                                   // reordered
	send(16, offset)                                   // 14 and 15 lost
	s.onOwdMessage(nil, []byte{owdTypeUpBeacon, 0, 0}) // truncated: ignored

	snap := s.owd.snapshot()
	for k, want := range map[string]int64{"upBeaconsReceived": 5, "upBeaconsLost": 2, "upBeaconsReordered": 1} {
		if snap[k] != want {
			t.Errorf("%s = %v, want %d", k, snap[k], want)
		}
	}
	l.Close()

	f, err := os.Open(filepath.Join(l.Dir, "owd.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	n := 0
	for sc := bufio.NewScanner(f); sc.Scan(); n++ {
		var r struct {
			Kind string `json:"kind"`
			Data struct {
				Seq   uint32   `json:"seq"`
				OwdMs *float64 `json:"owdMs"`
			} `json:"data"`
		}
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		if r.Kind != "beacon" {
			t.Fatalf("kind %q, want beacon", r.Kind)
		}
		switch {
		case r.Data.Seq == 10:
			if r.Data.OwdMs != nil {
				t.Errorf("seq 10: owdMs %v, want null without an offset", *r.Data.OwdMs)
			}
		case r.Data.OwdMs == nil || *r.Data.OwdMs < 30 || *r.Data.OwdMs > 80:
			t.Errorf("seq %d: owdMs %v, want about 30", r.Data.Seq, r.Data.OwdMs)
		}
	}
	if n != 5 {
		t.Errorf("%d records logged, want 5", n)
	}
}
