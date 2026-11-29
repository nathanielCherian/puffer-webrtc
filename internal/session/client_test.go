package session

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"puffer-webrtc-v2/internal/logs"
)

// A batch the browser sends again (it timed out waiting for the response) must
// not be stored twice, and records without seq (older pages) are always stored.
func TestAppendClientSkipsResentRecords(t *testing.T) {
	l, err := logs.NewSession(t.TempDir(), "test")
	if err != nil {
		t.Fatal(err)
	}
	s := &Session{log: l}
	steps := []struct {
		body string
		want int
	}{
		{`{"records":[{"t":1,"seq":1,"kind":"a","data":{}},{"t":2,"seq":2,"kind":"b","data":{}}]}`, 2},
		{`{"records":[{"t":1,"seq":1,"kind":"a","data":{}},{"t":2,"seq":2,"kind":"b","data":{}},{"t":3,"seq":3,"kind":"c","data":{}}]}`, 1},
		{`{"records":[{"t":4,"kind":"old","data":{}},{"t":4,"kind":"old","data":{}}]}`, 2},
		{`{"records":[{"t":3,"seq":3,"kind":"c","data":{}}]}`, 0},
	}
	for i, st := range steps {
		n, err := s.AppendClient([]byte(st.body))
		if err != nil || n != st.want {
			t.Fatalf("step %d: stored %d, err %v; want %d", i, n, err, st.want)
		}
	}
	if got := s.clientDups.Load(); got != 3 {
		t.Errorf("duplicates = %d, want 3", got)
	}
	l.Close()

	f, err := os.Open(filepath.Join(l.Dir, "client.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var kinds []string
	var seqs []int64
	for sc := bufio.NewScanner(f); sc.Scan(); {
		var r clientRecord
		if err := json.Unmarshal(sc.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		kinds = append(kinds, r.Kind)
		seqs = append(seqs, r.Seq)
	}
	if got, want := len(kinds), 5; got != want {
		t.Fatalf("stored %v, want %d records", kinds, want)
	}
	for i, want := range []int64{1, 2, 3, 0, 0} {
		if seqs[i] != want {
			t.Errorf("record %d: seq %d, want %d (kinds %v)", i, seqs[i], want, kinds)
		}
	}
}
