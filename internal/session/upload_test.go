package session

import (
	"bytes"
	"compress/gzip"
	"strings"
	"testing"
)

func gz(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	if _, err := w.Write([]byte(s)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestDecodeUpload(t *testing.T) {
	const body = `{"records":[{"t":1,"seq":1,"kind":"a","data":{}}]}`
	for _, enc := range []string{"", "identity"} {
		got, err := DecodeUpload([]byte(body), enc, 1<<20)
		if err != nil || string(got) != body {
			t.Errorf("encoding %q: %q, %v", enc, got, err)
		}
	}
	for _, enc := range []string{"gzip", " GZIP "} {
		got, err := DecodeUpload(gz(t, body), enc, 1<<20)
		if err != nil || string(got) != body {
			t.Errorf("encoding %q: %q, %v", enc, got, err)
		}
	}
	if _, err := DecodeUpload([]byte(body), "gzip", 1<<20); err == nil {
		t.Error("plain body labelled gzip: no error")
	}
	if _, err := DecodeUpload([]byte(body), "br", 1<<20); err == nil {
		t.Error("unsupported encoding: no error")
	}
	// A small body that inflates past the limit is refused, not held in memory.
	if _, err := DecodeUpload(gz(t, strings.Repeat("a", 1<<20)), "gzip", 1<<10); err == nil {
		t.Error("oversized inflated body: no error")
	}
	if got, err := DecodeUpload(gz(t, strings.Repeat("a", 1<<10)), "gzip", 1<<10); err != nil || len(got) != 1<<10 {
		t.Errorf("body exactly at the limit: %d bytes, %v", len(got), err)
	}
}
