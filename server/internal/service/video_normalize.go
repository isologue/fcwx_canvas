package service

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const videoTranscodeTimeout = 3 * time.Minute

// VideoNormalization 是上传视频的浏览器兼容归一化结果。
// 已经是浏览器可播放的 H.264/AAC MP4 时原样保留；HEVC（iPhone 默认）、
// 其他编码或非 MP4 视频会转成 H.264/AAC MP4；转码失败时回退原文件并标记 Unsupported，
// 让前端展示明确的“浏览器不支持该视频编码”提示，而不是黑屏。
type VideoNormalization struct {
	Content        []byte
	MimeType       string
	Codec          string
	SourceCodec    string
	Transcoded     bool
	Unsupported    bool
	TranscodeError string
}

// NormalizeVideoForUpload 检测视频编码并尽量产出浏览器可播放的 H.264 MP4。
// 不返回 error：转码失败属于可降级情况，原文件仍可上传/下载，响应与节点元数据会标记 Unsupported。
func NormalizeVideoForUpload(ctx context.Context, content []byte, mimeType string) VideoNormalization {
	mimeType = strings.ToLower(strings.TrimSpace(mimeType))
	if !strings.HasPrefix(mimeType, "video/") {
		return VideoNormalization{Content: content, MimeType: mimeType}
	}
	sourceCodec := "unknown"
	if mimeType == "video/mp4" {
		if codecs, ok := MP4CodecsFromBytes(content); ok {
			sourceCodec = codecs.Video
			if IsBrowserPlayableMP4(codecs) {
				return VideoNormalization{Content: content, MimeType: "video/mp4", Codec: codecs.Video, SourceCodec: codecs.Video}
			}
		}
	} else if idx := strings.IndexByte(mimeType, '/'); idx >= 0 {
		sourceCodec = mimeType[idx+1:]
	}

	transcoded, err := transcodeVideoToH264(ctx, content)
	if err != nil {
		return VideoNormalization{
			Content: content, MimeType: mimeType, Codec: sourceCodec, SourceCodec: sourceCodec,
			Unsupported: true, TranscodeError: err.Error(),
		}
	}
	if codecs, ok := MP4CodecsFromBytes(transcoded); !ok || !IsBrowserPlayableMP4(codecs) {
		return VideoNormalization{
			Content: content, MimeType: mimeType, Codec: sourceCodec, SourceCodec: sourceCodec,
			Unsupported: true, TranscodeError: "ffmpeg 输出的视频仍不是 H.264/AAC MP4",
		}
	}
	return VideoNormalization{
		Content: transcoded, MimeType: "video/mp4", Codec: "h264", SourceCodec: sourceCodec, Transcoded: true,
	}
}

func transcodeVideoToH264(ctx context.Context, content []byte) ([]byte, error) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		return nil, fmt.Errorf("服务器未安装 ffmpeg: %w", err)
	}
	dir, err := os.MkdirTemp("", "fcwx-video-*")
	if err != nil {
		return nil, fmt.Errorf("创建视频转码临时目录失败: %w", err)
	}
	defer os.RemoveAll(dir)
	input := filepath.Join(dir, "input")
	output := filepath.Join(dir, "output.mp4")
	if err := os.WriteFile(input, content, 0o600); err != nil {
		return nil, fmt.Errorf("写入视频临时文件失败: %w", err)
	}
	runCtx, cancel := context.WithTimeout(ctx, videoTranscodeTimeout)
	defer cancel()
	// 统一输出 H.264 High + yuv420p + AAC + faststart；veryfast 对 16MB/18s 的视频约 1.6s，
	// 转完通常比原始 HEVC 小很多，同步转码比把原文件推 WebDAV 更快。
	args := []string{
		"-hide_banner", "-loglevel", "error", "-nostdin", "-y",
		"-i", input,
		"-map", "0:v:0", "-map", "0:a:0?",
		"-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
		"-pix_fmt", "yuv420p", "-profile:v", "high", "-level", "4.1",
		"-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
		"-c:a", "aac", "-b:a", "128k",
		"-movflags", "+faststart", "-max_muxing_queue_size", "1024",
		output,
	}
	cmd := exec.CommandContext(runCtx, "ffmpeg", args...)
	var stderr bytes.Buffer
	cmd.Stdout = io.Discard
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if runCtx.Err() == context.DeadlineExceeded {
			return nil, fmt.Errorf("视频转码超时（超过 %s）", videoTranscodeTimeout)
		}
		detail := strings.TrimSpace(stderr.String())
		if len(detail) > 800 {
			detail = detail[len(detail)-800:]
		}
		if detail == "" {
			return nil, fmt.Errorf("视频转码失败: %w", err)
		}
		return nil, fmt.Errorf("视频转码失败: %v: %s", err, detail)
	}
	out, err := os.ReadFile(output)
	if err != nil {
		return nil, fmt.Errorf("读取转码结果失败: %w", err)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("视频转码结果为空")
	}
	return out, nil
}
