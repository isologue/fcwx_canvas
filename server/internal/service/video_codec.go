package service

import "encoding/binary"

// MP4Codecs 是一次 MP4 探测得到的编码信息；值为 stsd 里的 sample entry 类型
// （如 avc1 / hvc1 / mp4a），而不是 ffprobe 的 codec_name，避免运行时依赖 ffprobe 做判断。
type MP4Codecs struct {
	Video string
	Audio string
}

// IsBrowserPlayableMP4 判断 MP4 是否能被主流浏览器直接播放：H.264 (avc1/avc3) + AAC (mp4a)
// 或无音轨。HEVC(hvc1/hev1)、AV1、10-bit H.264 等由调用方转成 H.264 预览。
func IsBrowserPlayableMP4(codecs MP4Codecs) bool {
	if codecs.Video != "avc1" && codecs.Video != "avc3" {
		return false
	}
	return codecs.Audio == "" || codecs.Audio == "mp4a"
}

// MP4CodecsFromBytes 遍历 MP4 box 的 moov/trak/mdia/minf/stbl/stsd，读取视频和音频 sample entry。
// 只做浏览器兼容判断需要的解析，不依赖外部进程；任意畸形结构都返回 ok=false，由调用方尝试转码兜底。
func MP4CodecsFromBytes(data []byte) (MP4Codecs, bool) {
	moov, ok := findMP4Child(data, 0, len(data), "moov")
	if !ok {
		return MP4Codecs{}, false
	}
	codecs := MP4Codecs{}
	found := false
	for _, trak := range mp4Children(data, moov.payloadStart, moov.end) {
		if trak.typ != "trak" {
			continue
		}
		handler, ok := mp4TrackHandler(data, trak)
		if !ok || (handler != "vide" && handler != "soun") {
			continue
		}
		entries := mp4TrackSampleEntries(data, trak)
		if len(entries) == 0 {
			continue
		}
		found = true
		if handler == "vide" && codecs.Video == "" {
			codecs.Video = entries[0]
		}
		if handler == "soun" && codecs.Audio == "" {
			codecs.Audio = entries[0]
		}
	}
	if !found || codecs.Video == "" {
		return MP4Codecs{}, false
	}
	return codecs, true
}

type mp4Box struct {
	typ          string
	payloadStart int
	end          int
}

func findMP4Child(data []byte, start, end int, typ string) (mp4Box, bool) {
	for _, box := range mp4Children(data, start, end) {
		if box.typ == typ {
			return box, true
		}
	}
	return mp4Box{}, false
}

func mp4Children(data []byte, start, end int) []mp4Box {
	if start < 0 || end > len(data) || start > end {
		return nil
	}
	var result []mp4Box
	for offset := start; offset+8 <= end; {
		size := uint64(binary.BigEndian.Uint32(data[offset : offset+4]))
		header := 8
		if size == 1 {
			if offset+16 > end {
				break
			}
			size = binary.BigEndian.Uint64(data[offset+8 : offset+16])
			header = 16
		} else if size == 0 {
			size = uint64(end - offset)
		}
		if size < uint64(header) || size > uint64(end-offset) {
			break
		}
		boxEnd := offset + int(size)
		result = append(result, mp4Box{
			typ:          string(data[offset+4 : offset+8]),
			payloadStart: offset + header,
			end:          boxEnd,
		})
		offset = boxEnd
	}
	return result
}

func mp4TrackHandler(data []byte, trak mp4Box) (string, bool) {
	mdia, ok := findMP4Child(data, trak.payloadStart, trak.end, "mdia")
	if !ok {
		return "", false
	}
	hdlr, ok := findMP4Child(data, mdia.payloadStart, mdia.end, "hdlr")
	if !ok || hdlr.payloadStart+12 > hdlr.end {
		return "", false
	}
	return string(data[hdlr.payloadStart+8 : hdlr.payloadStart+12]), true
}

func mp4TrackSampleEntries(data []byte, trak mp4Box) []string {
	mdia, ok := findMP4Child(data, trak.payloadStart, trak.end, "mdia")
	if !ok {
		return nil
	}
	minf, ok := findMP4Child(data, mdia.payloadStart, mdia.end, "minf")
	if !ok {
		return nil
	}
	stbl, ok := findMP4Child(data, minf.payloadStart, minf.end, "stbl")
	if !ok {
		return nil
	}
	stsd, ok := findMP4Child(data, stbl.payloadStart, stbl.end, "stsd")
	if !ok || stsd.payloadStart+8 > stsd.end {
		return nil
	}
	// stsd 是 FullBox：4 字节 version/flags + 4 字节 entry_count，之后是 sample entry boxes。
	entryCount := binary.BigEndian.Uint32(data[stsd.payloadStart+4 : stsd.payloadStart+8])
	entries := mp4Children(data, stsd.payloadStart+8, stsd.end)
	if entryCount > 0 && uint32(len(entries)) > entryCount {
		entries = entries[:entryCount]
	}
	result := make([]string, 0, len(entries))
	for _, entry := range entries {
		result = append(result, entry.typ)
	}
	return result
}
