package service

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func testMP4Box(typ string, payload []byte) []byte {
	out := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint32(out[:4], uint32(len(out)))
	copy(out[4:8], typ)
	copy(out[8:], payload)
	return out
}

func testMP4Track(handler, entryType string) []byte {
	hdlrPayload := make([]byte, 12)
	copy(hdlrPayload[8:], handler)
	entry := testMP4Box(entryType, make([]byte, 8))
	stsdPayload := make([]byte, 8)
	binary.BigEndian.PutUint32(stsdPayload[4:8], 1)
	stsdPayload = append(stsdPayload, entry...)
	stbl := testMP4Box("stbl", testMP4Box("stsd", stsdPayload))
	minf := testMP4Box("minf", stbl)
	mdia := testMP4Box("mdia", append(testMP4Box("hdlr", hdlrPayload), minf...))
	return testMP4Box("trak", mdia)
}

func testMP4(videoEntry, audioEntry string) []byte {
	var moov []byte
	moov = append(moov, testMP4Track("vide", videoEntry)...)
	if audioEntry != "" {
		moov = append(moov, testMP4Track("soun", audioEntry)...)
	}
	ftyp := testMP4Box("ftyp", []byte("isom\x00\x00\x00\x00isom"))
	return append(ftyp, testMP4Box("moov", moov)...)
}

func TestMP4CodecsFromBytesAndBrowserPlayable(t *testing.T) {
	cases := []struct {
		name, video, audio string
		playable           bool
	}{
		{"HEVC + AAC (iPhone)", "hvc1", "mp4a", false},
		{"HEVC hev1 + AAC", "hev1", "mp4a", false},
		{"H.264 + AAC", "avc1", "mp4a", true},
		{"H.264 avc3 without audio", "avc3", "", true},
		{"H.264 + AC-3 audio", "avc1", "ac-3", false},
		{"AV1 + AAC", "av01", "mp4a", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			codecs, ok := MP4CodecsFromBytes(testMP4(tc.video, tc.audio))
			if !ok {
				t.Fatalf("合成 MP4 应能解析 codecs")
			}
			if codecs.Video != tc.video || codecs.Audio != tc.audio {
				t.Fatalf("codecs = %+v，期望 video=%s audio=%s", codecs, tc.video, tc.audio)
			}
			if got := IsBrowserPlayableMP4(codecs); got != tc.playable {
				t.Fatalf("playable = %v，期望 %v", got, tc.playable)
			}
		})
	}
	if _, ok := MP4CodecsFromBytes([]byte("not an mp4")); ok {
		t.Fatal("非法/截断 MP4 不应解析成功")
	}
	if _, ok := MP4CodecsFromBytes(nil); ok {
		t.Fatal("空内容不应解析成功")
	}
}

func TestNormalizeVideoKeepsPlayableH264(t *testing.T) {
	content := testMP4("avc1", "mp4a")
	result := NormalizeVideoForUpload(context.Background(), content, "video/mp4")
	if result.Transcoded || result.Unsupported {
		t.Fatalf("已经是 H.264/AAC 的 MP4 不应转码或标为不支持: %+v", result)
	}
	if !bytes.Equal(result.Content, content) || result.MimeType != "video/mp4" || result.Codec != "avc1" {
		t.Fatalf("原样保留结果异常: mime=%s codec=%s len=%d", result.MimeType, result.Codec, len(result.Content))
	}
}

func TestNormalizeVideoFallsBackWhenTranscodeFails(t *testing.T) {
	// 结构上是 HEVC MP4，但内容是假的：ffmpeg 会失败，必须保留原文件并标 Unsupported，不能丢上传。
	content := testMP4("hvc1", "mp4a")
	result := NormalizeVideoForUpload(context.Background(), content, "video/mp4")
	if result.Transcoded {
		t.Fatal("假视频不应转码成功")
	}
	if !result.Unsupported || result.TranscodeError == "" {
		t.Fatalf("转码失败应标记 Unsupported 并保留错误，实际 %+v", result)
	}
	if !bytes.Equal(result.Content, content) || result.MimeType != "video/mp4" {
		t.Fatalf("转码失败应回退原文件，实际 mime=%s len=%d", result.MimeType, len(result.Content))
	}
}

func TestNormalizeVideoTranscodesRealHEVC(t *testing.T) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("环境没有 ffmpeg，跳过真实转码用例（生产镜像已安装 ffmpeg）")
	}
	dir := t.TempDir()
	input := filepath.Join(dir, "source-hevc.mp4")
	cmd := exec.Command(ffmpeg,
		"-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.4",
		"-f", "lavfi", "-i", "sine=frequency=440:duration=0.4",
		"-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error",
		"-tag:v", "hvc1", "-pix_fmt", "yuv420p",
		"-c:a", "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart",
		input,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("当前 ffmpeg 无法生成 HEVC 夹具（%v）: %s", err, out)
	}
	content, err := os.ReadFile(input)
	if err != nil {
		t.Fatalf("读取 HEVC 夹具失败: %v", err)
	}
	codecs, ok := MP4CodecsFromBytes(content)
	if !ok || codecs.Video != "hvc1" {
		t.Fatalf("HEVC 夹具解析异常: ok=%v codecs=%+v", ok, codecs)
	}
	result := NormalizeVideoForUpload(context.Background(), content, "video/mp4")
	if !result.Transcoded || result.Unsupported {
		t.Fatalf("真实 HEVC 应转码成功，实际 %+v", result)
	}
	if result.MimeType != "video/mp4" || result.Codec != "h264" || result.SourceCodec != "hvc1" {
		t.Fatalf("转码结果元信息异常: %+v", result)
	}
	outCodecs, ok := MP4CodecsFromBytes(result.Content)
	if !ok || !IsBrowserPlayableMP4(outCodecs) {
		t.Fatalf("转码结果不是浏览器可播放的 H.264/AAC: ok=%v codecs=%+v", ok, outCodecs)
	}
	if !bytes.Equal(content, mustReadFile(t, input)) {
		t.Fatal("原文件夹具不应被修改")
	}
}

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取 %s 失败: %v", path, err)
	}
	return data
}
