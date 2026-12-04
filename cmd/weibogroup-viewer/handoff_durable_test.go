package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func durableFixture(t *testing.T) (string, *handbackJournal) {
	t.Helper()
	t.Setenv("COMPOSE_PROJECT_NAME", "durability-fixture")
	root := t.TempDir()
	dir := filepath.Join(root, "approved")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"approval.json", "runtime.cjs", "cache.cjs", "compose.json", "viewer.yaml", "viewer-rollback.yaml"} {
		if err := writeSyncedHandoffFile(filepath.Join(dir, name), []byte("synthetic-only-"+name), 0444); err != nil {
			t.Fatal(err)
		}
	}
	resources, err := approvedResources(dir)
	if err != nil {
		t.Fatal(err)
	}
	return root, &handbackJournal{Version: 1, Scope: journalScope(), Original: handoffReport{Instance: "operation", Phase: "drained"}, Directory: dir, Resources: resources}
}
func TestJournalPublicationSyncFailures(t *testing.T) {
	for _, stage := range []string{"resource", "resource-directory", "journal-file", "publication-directory"} {
		t.Run(stage, func(t *testing.T) {
			root, j := durableFixture(t)
			original := syncHandoffFile
			defer func() { syncHandoffFile = original }()
			injected := false
			syncHandoffFile = func(f *os.File) error {
				published := false
				if _, err := os.Stat(filepath.Join(root, "journal.json")); err == nil {
					published = true
				}
				hit := stage == "resource" && filepath.Base(f.Name()) == "viewer.yaml" || stage == "resource-directory" && f.Name() == j.Directory || stage == "journal-file" && strings.HasPrefix(filepath.Base(f.Name()), "journal-") || stage == "publication-directory" && f.Name() == root && published
				if hit && !injected {
					injected = true
					return errors.New("controlled sync failure")
				}
				return original(f)
			}
			if err := saveHandoffJournal(root, j); err == nil || !injected {
				t.Fatalf("fault %s not observed: %v", stage, err)
			}
			syncHandoffFile = original
			if _, err := os.Stat(filepath.Join(root, "journal.json")); err == nil {
				if _, err = readHandoffJournal(root); err != nil {
					t.Fatalf("published incomplete references: %v", err)
				}
			}
			if err := saveHandoffJournal(root, j); err != nil {
				t.Fatal(err)
			}
			restored, err := readHandoffJournal(root)
			if err != nil || restored.Original.Instance != "operation" {
				t.Fatalf("cannot recover: %v", err)
			}
			for name := range j.Resources {
				if _, err = os.Stat(filepath.Join(j.Directory, name)); err != nil {
					t.Fatal("referenced resource removed")
				}
			}
		})
	}
}
func TestJournalRejectsCorruptReferencedSnapshot(t *testing.T) {
	root, j := durableFixture(t)
	if err := saveHandoffJournal(root, j); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(j.Directory, "viewer.yaml")
	if err := os.Chmod(file, 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("truncated"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := readHandoffJournal(root); err == nil {
		t.Fatal("corrupt referenced snapshot accepted")
	}
}

func TestCompletedJournalAllowsUnreferencedArchivedResources(t *testing.T) {
	root, j := durableFixture(t)
	j.Accepted = true
	if err := saveHandoffJournal(root, j); err != nil {
		t.Fatal(err)
	}
	original := snapshotReferences
	defer func() { snapshotReferences = original }()
	if err := os.Rename(j.Directory, j.Directory+"-archive"); err != nil {
		t.Fatal(err)
	}
	snapshotReferences = func(string, string) (bool, error) { return true, nil }
	if _, err := readHandoffJournal(root); err == nil {
		t.Fatal("referenced snapshot was not protected")
	}
	snapshotReferences = func(string, string) (bool, error) { return false, nil }
	if next, err := readHandoffJournal(root); err != nil || next != nil {
		t.Fatalf("completed history blocked next operation: %v", err)
	}
	j.Accepted = false
	// Restore only to publish a pending record, then archive again.
	if err := os.Rename(j.Directory+"-archive", j.Directory); err != nil {
		t.Fatal(err)
	}
	if err := saveHandoffJournal(root, j); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(j.Directory, j.Directory+"-archive"); err != nil {
		t.Fatal(err)
	}
	if _, err := readHandoffJournal(root); err == nil {
		t.Fatal("pending journal ignored missing resources")
	}
}
