package exporter

import (
	"archive/zip"
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

var precomputedCols = [26]string{
	"A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
	"N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
}

// StreamingXLSX writes a valid OOXML (.xlsx) workbook directly to an io.Writer
// using inline strings (<c t="inlineStr">), keeping memory usage strictly O(1)
// regardless of row count.
type StreamingXLSX struct {
	outBuf *bufio.Writer
	zw     *zip.Writer
	sheetW *bufio.Writer
	rowBuf []byte
	rowNum int
	closed bool
}

func sanitizeSheetName(name string) string {
	s := strings.TrimSpace(name)
	if s == "" {
		return "Messages"
	}
	var b strings.Builder
	b.Grow(len(s))
	runes := 0
	for _, r := range s {
		if runes >= 31 {
			break
		}
		switch r {
		case ':', '\\', '/', '?', '*', '[', ']':
			b.WriteByte('_')
		default:
			if r >= 0x20 {
				b.WriteRune(r)
			} else {
				b.WriteByte('_')
			}
		}
		runes++
	}
	res := strings.Trim(b.String(), "' ")
	if res == "" {
		return "Messages"
	}
	return res
}

// NewStreamingXLSX creates an OOXML streaming workbook writer on w.
func NewStreamingXLSX(w io.Writer, sheetName string, colWidths []int) (*StreamingXLSX, error) {
	outBuf := bufio.NewWriterSize(w, 64*1024)
	zw := zip.NewWriter(outBuf)
	if err := writeZipText(zw, "[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`); err != nil {
		return nil, err
	}
	if err := writeZipText(zw, "_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`); err != nil {
		return nil, err
	}
	if err := writeZipText(zw, "xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`); err != nil {
		return nil, err
	}
	if err := writeZipText(zw, "xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>
  <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>
</styleSheet>`); err != nil {
		return nil, err
	}
	sheetName = sanitizeSheetName(sheetName)
	wbXML := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="%s" sheetId="1" r:id="rId1"/></sheets>
</workbook>`, xmlEscape(sheetName))
	if err := writeZipText(zw, "xl/workbook.xml", wbXML); err != nil {
		return nil, err
	}

	sheetFile, err := zw.Create("xl/worksheets/sheet1.xml")
	if err != nil {
		return nil, err
	}
	bw := bufio.NewWriterSize(sheetFile, 64*1024)
	if _, err := bw.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`); err != nil {
		return nil, err
	}
	if len(colWidths) > 0 {
		if _, err := bw.WriteString("<cols>"); err != nil {
			return nil, err
		}
		for i, width := range colWidths {
			if _, err := fmt.Fprintf(bw, `<col min="%d" max="%d" width="%d" customWidth="1"/>`, i+1, i+1, width); err != nil {
				return nil, err
			}
		}
		if _, err := bw.WriteString("</cols>"); err != nil {
			return nil, err
		}
	}
	if _, err := bw.WriteString("<sheetData>"); err != nil {
		return nil, err
	}
	return &StreamingXLSX{
		outBuf: outBuf,
		zw:     zw,
		sheetW: bw,
		rowBuf: make([]byte, 0, 512),
	}, nil
}

// WriteRow writes one row of string cells using XML-escaped inline strings.
func (x *StreamingXLSX) WriteRow(cells []string) error {
	x.rowNum++
	buf := x.rowBuf[:0]
	buf = append(buf, `<row r="`...)
	buf = strconv.AppendInt(buf, int64(x.rowNum), 10)
	buf = append(buf, `">`...)
	for i, val := range cells {
		buf = append(buf, `<c r="`...)
		if i < len(precomputedCols) {
			buf = append(buf, precomputedCols[i]...)
		} else {
			buf = appendXLSXColName(buf, i)
		}
		buf = strconv.AppendInt(buf, int64(x.rowNum), 10)
		buf = append(buf, `" t="inlineStr"><is><t xml:space="preserve">`...)
		buf = appendXMLEscaped(buf, val)
		buf = append(buf, `</t></is></c>`...)
	}
	buf = append(buf, `</row>`...)
	x.rowBuf = buf
	_, err := x.sheetW.Write(buf)
	return err
}

// Close finalizes the worksheet XML and closes the underlying zip writer.
func (x *StreamingXLSX) Close() error {
	if x.closed {
		return nil
	}
	x.closed = true
	if _, err := x.sheetW.WriteString("</sheetData></worksheet>"); err != nil {
		_ = x.zw.Close()
		_ = x.outBuf.Flush()
		return err
	}
	if err := x.sheetW.Flush(); err != nil {
		_ = x.zw.Close()
		_ = x.outBuf.Flush()
		return err
	}
	if err := x.zw.Close(); err != nil {
		_ = x.outBuf.Flush()
		return err
	}
	return x.outBuf.Flush()
}

func writeZipText(zw *zip.Writer, name, content string) error {
	f, err := zw.Create(name)
	if err != nil {
		return err
	}
	_, err = io.WriteString(f, content)
	return err
}

func appendXLSXColName(dst []byte, index int) []byte {
	var buf [8]byte
	pos := len(buf)
	n := index + 1
	for n > 0 {
		n--
		pos--
		buf[pos] = byte('A' + n%26)
		n /= 26
	}
	return append(dst, buf[pos:]...)
}

func xmlEscape(s string) string {
	return string(appendXMLEscaped(make([]byte, 0, len(s)), s))
}

func appendXMLEscaped(dst []byte, s string) []byte {
	start := 0
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			var esc string
			skip := false
			switch b {
			case '&':
				esc = "&amp;"
			case '<':
				esc = "&lt;"
			case '>':
				esc = "&gt;"
			case '"':
				esc = "&quot;"
			case '\'':
				esc = "&apos;"
			default:
				if b >= 0x20 || b == 0x09 || b == 0x0A || b == 0x0D {
					i++
					continue
				}
				skip = true
			}
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			if !skip {
				dst = append(dst, esc...)
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if (r >= 0x20 && r <= 0xD7FF) || (r >= 0xE000 && r <= 0xFFFD) || (r >= 0x10000 && r <= 0x10FFFF) {
			i += size
			continue
		}
		if start < i {
			dst = append(dst, s[start:i]...)
		}
		i += size
		start = i
	}
	if start < len(s) {
		dst = append(dst, s[start:]...)
	}
	return dst
}
