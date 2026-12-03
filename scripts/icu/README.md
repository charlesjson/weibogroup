# Rules for the reference Viewer

The reference is 4562a698, replayed with Node 26.13.1, ICU 78.3 and ICU tzdata 2026a. The application uses named-zone offsets and local civil times. Its Go runtime reads TZif files from `internal/workerconfig/intl-zones.zip`.

- `tzdata2026a.zi` is compact IANA **rearguard** source. ICU uses the rearguard regional files, etcetera, factory and backward, without backzone. The data and its license are public domain. [IANA 2026a release](https://data.iana.org/time-zones/releases/tzdata2026a.tar.gz) · [ICU 78.3 build inputs](https://github.com/unicode-org/icu/blob/release-78.3/icu4c/source/tools/tzcode/Makefile.in)
- `icuzones` is the ICU 78.3 supplement, including SystemV, with its companion Unicode license in `LICENSE`. [ICU source](https://github.com/unicode-org/icu/blob/release-78.3/icu4c/source/tools/tzcode/icuzones)

To reproduce the compact IANA input in an empty directory, first verify the downloaded release. The tarball contains a release version file, so make keeps that file when building the data without tzcode sources.

```sh
echo '77b541725937bb53bd92bd484c0b43bec8545e2d3431ee01f04ef8f2203ba2b7  tzdata2026a.tar.gz' | sha256sum -c -
tar -xzf tzdata2026a.tar.gz
make -o version DATAFORM=rearguard tzdata.zi
echo 'a3524afb1ad642b919ee40ebc09085c004f013b6343b6264ad7feabd26d75962  tzdata.zi' | sha256sum -c -
```

In the repo, `go generate ./internal/workerconfig` checks both vendored input hashes and the reference Node/ICU versions. It invokes zic 2026f with fat TZif output, selects the names accepted by the reference Intl, and packages their resolved rules with sorted entries and fixed ZIP timestamps. The compiler's warning about the historical SystemV `min` year is expected; the ICU input explicitly uses fixed offsets before December 1901. Regeneration needs Node, the locked JSZip dependency and zic, and works offline. Verify the committed products with `git diff --exit-code -- internal/workerconfig/intl-zones.zip internal/workerconfig/zone-names.txt`.

For a second check using the actual ICU resource, obtain [zoneinfo64.txt from ICU 78.3](https://raw.githubusercontent.com/unicode-org/icu/release-78.3/icu4c/source/data/misc/zoneinfo64.txt) and run `python3 scripts/verify-icu-history.py /path/to/zoneinfo64.txt`. The verifier checks the pinned source digest, resolves ICU table links and compares total offsets immediately before and at its explicit transitions. The chroot contract compares local dates and future recurring transitions with the running reference Intl.
