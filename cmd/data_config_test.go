package main

import "testing"

func TestDataDirectoryConfiguration(t *testing.T) {
	t.Setenv("CHUAN_DATA_DIR", "")
	if got := getDataDir(); got != "data" {
		t.Fatalf("default directory = %q", got)
	}
	t.Setenv("CHUAN_DATA_DIR", "/app/data")
	if got := getDataDir(); got != "/app/data" {
		t.Fatalf("configured directory = %q", got)
	}
}
