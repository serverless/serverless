package version

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"sf-core/src/metadata"
	"sf-core/src/verify"
)

// installBaseURL is the stable install host, which publishes the signed
// versions index.
const installBaseURL = "https://install.serverless.com"

// indexFloor is the lowest versions list number this launcher accepts: the
// list that was current when it was released. The launcher release sets it
// with -ldflags "-X sf-core/src.indexFloor=<n>".
var indexFloor = "0"

// loadVersionsFile returns the list of releases getVersion resolves against.
// Tests replace it.
var loadVersionsFile = func(force bool) (*metadata.VersionsFile, error) {
	return getVerifiedVersionsFile(installBaseURL, force)
}

// verifiedCachePath is where the launcher keeps the last list it verified.
// Launchers released before verification keep their own cache in
// versions.json, from the unsigned list; this launcher never trusts that file
// while it can reach the host.
func verifiedCachePath() string {
	dir, _ := metadata.VersionsCachePath()
	return filepath.Join(dir, "versions-verified.json")
}

func asVersionsFile(index *verify.Index) *metadata.VersionsFile {
	return &metadata.VersionsFile{
		SupportedVersions: index.SupportedVersions,
		BlockedVersions:   index.BlockedVersions,
	}
}

// indexCheckedPath records when this launcher last asked for the signed list,
// or fell back after asking. Older launchers on the same machine refresh the
// unsigned versions.json and metadata.json's updateLastChecked, so that shared
// timestamp must not stop this launcher from asking for the signed list.
func indexCheckedPath() string {
	dir, _ := metadata.VersionsCachePath()
	return filepath.Join(dir, "versions-verified.checked")
}

// checkedWithinADay is true when the last check was less than a day ago. A
// check time more than a few minutes in the future (a clock that was wrong
// or was set back, or a home folder restored from another machine) counts as
// no check, so it cannot postpone the next one until that time comes.
func checkedWithinADay() bool {
	info, err := os.Stat(indexCheckedPath())
	if err != nil {
		return false
	}
	checked, now := info.ModTime(), time.Now()
	return !checked.After(now.Add(5*time.Minute)) && checked.Add(24*time.Hour).After(now)
}

// markChecked records this launcher's check and keeps updating the shared
// timestamp, which older launchers read.
func markChecked() {
	metadata.TouchLocalMetadataTimestamp()
	path := indexCheckedPath()
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	if os.WriteFile(path, nil, 0o644) == nil {
		now := time.Now()
		_ = os.Chtimes(path, now, now)
	}
}

// getVerifiedVersionsFile returns the signed versions list: the cached one when
// it was checked within a day, otherwise the latest one from baseURL after
// verifying it with the compiled-in keys. The list's number must be at least
// the launcher's floor and the newest list this machine has verified, so an
// older list served again cannot hide newer releases.
func getVerifiedVersionsFile(baseURL string, force bool) (*metadata.VersionsFile, error) {
	keys, err := trustedKeys("stable")
	if err != nil {
		return nil, err
	}
	path := verifiedCachePath()
	floor, _ := strconv.Atoi(indexFloor)
	cached := readVerifiedCache(path, keys)
	belowFloor := cached != nil && cached.Sequence < floor
	if belowFloor {
		// Cached by an older launcher, before the list this launcher was
		// built with: this launcher refuses it, as it would from the host,
		// and treats the machine as having no verified list.
		cached = nil
	}
	legacy := readLegacyVersions()
	// A list fetched, or a fallback taken, within the last day is reused
	// without a request, as launchers always did, unless this launcher has
	// just refused the cached list.
	if !force && !belowFloor && checkedWithinADay() {
		if cached != nil {
			return asVersionsFile(cached), nil
		}
		if legacy != nil {
			return legacy, nil
		}
	}
	minSequence := floor
	if cached != nil && cached.Sequence > minSequence {
		minSequence = cached.Sequence
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	index, _, keyID, err := verify.FetchIndex(ctx, &http.Client{Timeout: time.Minute}, baseURL, keys, minSequence)
	if err == nil {
		index, cachedNow := writeVerifiedCache(path, index, keyID, keys)
		// A list that could not be cached does not count as the day's check,
		// and clears an earlier one: the next command asks again rather than
		// reusing an older cached list.
		if cachedNow {
			markChecked()
		} else {
			_ = os.Remove(indexCheckedPath())
		}
		// This runs at most once a day, so it also clears a killed install's
		// leftovers on a machine that never installs another release.
		if homeDir, err := os.UserHomeDir(); err == nil {
			removeStaleTemporaryDirs(filepath.Join(homeDir, ".serverless", "releases"))
		}
		return asVersionsFile(index), nil
	}

	// A fallback below counts as the day's check, so a list that is not
	// served or does not verify is retried once a day, not on every command.
	fallBack := func(vf *metadata.VersionsFile) (*metadata.VersionsFile, error) {
		markChecked()
		return vf, nil
	}
	var verr *verify.Error
	isInvalid := errors.As(err, &verr)
	var unavailable *verify.UnavailableError
	isUnavailable := errors.As(err, &unavailable)
	code := verify.CodeIndexInvalid
	detail := err.Error()
	if isInvalid {
		code, detail = verr.Code, verr.Detail
	}

	if !isInvalid {
		// Not served, or not reachable: use the list verified earlier, as
		// launchers always have. Every archive is still checked against its
		// own signature.
		if cached != nil {
			return fallBack(asVersionsFile(cached))
		}
	} else {
		if verificationDisabled() {
			return unsignedVersions(baseURL, code)
		}
		if cached != nil {
			fmt.Fprintf(os.Stderr, "Warning: the latest list of Serverless Framework releases could not be verified (%s): %s. Using the list verified on this machine before (list %d). See %s\n", code, detail, cached.Sequence, docsLink(code))
			return fallBack(asVersionsFile(cached))
		}
	}
	// No verified list yet: the list an older launcher cached on this machine
	// keeps installed and pinned releases working, as before this launcher.
	if legacy != nil {
		if !isInvalid && !isUnavailable {
			// Offline: as quiet as launchers have always been.
			return fallBack(legacy)
		}
		fmt.Fprintf(os.Stderr, "Warning: the signed list of Serverless Framework releases could not be used (%s): %s. Using the list an older launcher cached on this machine. See %s\n", code, detail, docsLink(code))
		return fallBack(legacy)
	}
	if isInvalid || isUnavailable {
		// The host answered, but with no list that verifies, and this
		// machine has none. Taking the unsigned list instead would let
		// whoever controls the response skip the list check, so only the
		// switch does that.
		if verificationDisabled() {
			return unsignedVersions(baseURL, code)
		}
		return nil, fmt.Errorf("the list of Serverless Framework releases could not be verified: %s. Nothing was installed (%s). See %s", detail, code, docsLink(code))
	}
	return nil, fmt.Errorf("fetching %s/%s: %w", baseURL, verify.PointerName, err)
}

// readLegacyVersions returns the unsigned list that launchers released before
// verification cached, or nil.
func readLegacyVersions() *metadata.VersionsFile {
	_, legacyPath := metadata.VersionsCachePath()
	b, err := os.ReadFile(legacyPath)
	if err != nil {
		return nil
	}
	vf, err := parseVersions(b)
	if err != nil {
		return nil
	}
	return vf
}

// unsignedVersions is the skip switch's list: the unsigned versions.json,
// used for this command only and never cached, so the switch does not outlast
// the command that set it.
func unsignedVersions(baseURL, code string) (*metadata.VersionsFile, error) {
	fmt.Fprintf(os.Stderr, "Warning: the list of Serverless Framework releases was used without verification (%s): the check was skipped because %s is set. See %s\n", code, disableVerificationEnv, docsLink(code))
	body, err := fetchURL(baseURL + "/versions.json")
	if err != nil {
		return nil, fmt.Errorf("fetching %s/versions.json: %w", baseURL, err)
	}
	return parseVersions(body)
}

// verifiedCache is what versions-verified.json holds: the list, and the id of
// the key that verified it. Both are in one file, replaced with one rename, so
// a reader never pairs a key id from one write with a list from another.
type verifiedCache struct {
	KeyID string `json:"keyId"`
	verify.Index
}

// readVerifiedCache returns the cached list only while this launcher still
// trusts the key that verified it. After a key is replaced, a list it signed,
// and the list number it set as the newest seen, are dropped, and the launcher
// starts again from its floor: a stolen key that signed a list with an
// inflated number cannot keep the machine refusing every later list (the
// recovery TUF prescribes for a fast-forward attack).
func readVerifiedCache(path string, keys []verify.Key) *verify.Index {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var cache verifiedCache
	if json.Unmarshal(raw, &cache) != nil {
		return nil
	}
	trusted := false
	for _, key := range keys {
		if key.ID == cache.KeyID {
			trusted = true
		}
	}
	if !trusted {
		return nil
	}
	index, err := verify.ParseIndex(raw)
	if err != nil {
		return nil
	}
	return index
}

// Cache-lock tuning; variables so tests can shorten them.
var (
	cacheLockPollInterval = 50 * time.Millisecond
	cacheLockWaitTimeout  = 5 * time.Second
)

// lockVerifiedCache waits until this launcher is the only one writing the
// cached list and returns the function that ends that. Like lockRelease, it
// never fails a command for want of a lock. When the file system cannot lock
// the file, it returns without the lock. When another launcher still holds
// the lock after the wait, it returns busy, and the caller does not write:
// that launcher may be writing a newer list. The lock file is never deleted.
func lockVerifiedCache(path string) (unlock func(), busy bool) {
	noLock := func() {}
	f, err := os.OpenFile(path+".lock", os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return noLock, false
	}
	deadline := time.Now().Add(cacheLockWaitTimeout)
	for {
		ok, err := tryLockFile(f)
		if err != nil {
			_ = f.Close()
			return noLock, false
		}
		if ok {
			return func() {
				_ = unlockFile(f)
				_ = f.Close()
			}, false
		}
		if time.Now().After(deadline) {
			_ = f.Close()
			return noLock, true
		}
		time.Sleep(cacheLockPollInterval)
	}
}

// writeVerifiedCache caches index, verified with keyID, and returns the list
// to use: index, or the newer list another launcher cached meanwhile, which
// is kept. The cached list number never goes down while the key that set it
// is trusted. When another launcher holds the cache lock too long, index is
// used without caching it, so a newer list that launcher writes is kept.
// cached is true when the returned list is the one in the cache.
func writeVerifiedCache(path string, index *verify.Index, keyID string, keys []verify.Key) (_ *verify.Index, cached bool) {
	dir := filepath.Dir(path)
	_ = os.MkdirAll(dir, 0o755)
	unlock, busy := lockVerifiedCache(path)
	defer unlock()
	if current := readVerifiedCache(path, keys); current != nil && current.Sequence > index.Sequence {
		return current, true
	}
	if busy {
		return index, false
	}
	body, err := json.MarshalIndent(verifiedCache{KeyID: keyID, Index: *index}, "", "  ")
	if err != nil {
		return index, false
	}
	// A temporary file of its own, so launchers writing at the same time
	// never rename each other's partial file into place.
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return index, false
	}
	_, werr := tmp.Write(append(body, '\n'))
	cerr := tmp.Close()
	if werr != nil || cerr != nil || os.Rename(tmp.Name(), path) != nil {
		_ = os.Remove(tmp.Name())
		return index, false
	}
	return index, true
}
