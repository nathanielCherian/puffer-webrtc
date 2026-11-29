package admin

import (
	"math"
	"testing"
)

// An upload that took longer than a bucket is charted over the time it took,
// and the quiet buckets around it are zero rather than missing.
func TestSpreadAndRatePerSec(t *testing.T) {
	b := newBucketer(1)
	spread(b, 2.5, 2, 1000) // 2.5 s .. 4.5 s: 250, 500, 250 bytes in buckets 2, 3, 4
	spread(b, 6.2, 0, 300)  // instantaneous: all in bucket 6
	got := b.ratePerSec(1, 8.4)
	want := []float64{0, 0, 250, 500, 250, 0, 300, 0, 0}
	if len(got) != len(want) {
		t.Fatalf("%d points, want %d: %v", len(got), len(want), got)
	}
	total := 0.0
	for i, p := range got {
		if math.Abs(p[1]-want[i]) > 1e-9 || math.Abs(p[0]-(float64(i)+0.5)) > 1e-9 {
			t.Errorf("bucket %d: %+v, want value %v", i, p, want[i])
		}
		total += p[1]
	}
	if math.Abs(total-1300) > 1e-9 {
		t.Errorf("total %v, want 1300", total)
	}
}

func TestOwdWireBytes(t *testing.T) {
	for payload, want := range map[float64]float64{13: 109, 21: 117, 24: 117, 1100: 1193} {
		if got := owdWireBytes(payload); got != want {
			t.Errorf("owdWireBytes(%v) = %v, want %v", payload, got, want)
		}
	}
}
