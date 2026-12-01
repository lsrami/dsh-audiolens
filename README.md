# dsh-audiolens

English | [中文](README.zh-CN.md)

[AudioLens](https://github.com/SimZhou/vscode-audiolens) for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — a workspace audio viewer in the right sidebar: waveforms, spectrograms, per-channel tracks, selection export, and 17 UI languages.

> Port of the AudioLens VS Code extension (upstream @ `40b4e211`, Apache-2.0). The upstream rendering layer (34 files, 15k lines) is reused **unmodified** — all adaptation lives in `src/adapter/`.

## Install

```sh
dsh plugin add github:lsrami/dsh-audiolens
# or, once published:
dsh plugin add dsh-audiolens
```

> Git installs run the `prepare` build script; pnpm ≥10 asks you to allow it once in the profile's `pnpm-workspace.yaml` (`allowBuilds: dsh-audiolens: true`).

Restart DSH, then: right sidebar → **+** → **Workspace files** → double-click any audio file (`.wav .mp3 .flac .ogg .opus .m4a .pcm .raw`).

## Features

- Waveform + spectrogram (multi-view, zoom, selection)
- Per-channel tracks (mute/solo/gain/pan, 6+ channels verified)
- Selection analysis + play-selection loop
- Export selection as WAV; download whole file (byte-identical, sha256-verified)
- Raw PCM parameterized loading; WAV header inspection
- Large files: chunked reads past the 32 MB single-read cap (41 MB verified)
- Language selector in the toolbar (17 locales, English by default)

Not ported (by scope): Kaldi wav-ark, ffmpeg transcode fallback for m4a/aac, GB-scale streaming analysis, VS Code hover path links.

## Development

```sh
npm install                     # esbuild + playwright-core
node scripts/build-client.mjs   # rebuild lib/client.js
npm test                        # 14 self-contained unit tests
```

The client bundle is hand-written to the DSH module-loader format (`window.__ModuleLoader__.load({ id, factory })`); React is external, provided by the DSH runtime.

`dev-assets/` holds machine-specific verification harnesses used during the port; see its README.

## Attribution

Upstream: [SimZhou/vscode-audiolens](https://github.com/SimZhou/vscode-audiolens) (Apache-2.0).
This port adapts its webview to the DSH client environment; see `spec/SPEC.md` for the full extension-point mapping and frozen upstream baseline.

## License

Apache-2.0
