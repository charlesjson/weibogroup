package exporter

import (
	"archive/zip"
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// StreamingXLSX writes a valid OOXML (.xlsx) workbook directly to an io.Writer
// using inline strings (<c t="inlineStr">), keeping memory usage strictly O(1)
// regardless of row count.
type StreamingXLSX struct {
	zw     *zip.Writer
	sheetW *bufio.Writer
	rowNum int
	closed bool
}

// NewStreamingXLSX creates an OOXML streaming workbook writer on w.
func NewStreamingXLSX(w io.Writer, sheetName string, colWidths []int) (*StreamingXLSX, error) {
	zw := zip.NewWriter(w)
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
	if sheetName == "" {
		sheetName = "Messages"
	}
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
	return &StreamingXLSX{zw: zw, sheetW: bw}, nil
}

// WriteRow writes one row of string cells using XML-escaped inline strings.
func (x *StreamingXLSX) WriteRow(cells []string) error {
	x.rowNum++
	if _, err := fmt.Fprintf(x.sheetW, `<row r="%d">`, x.rowNum); err != nil {
		return err
	}
	for i, val := range cells {
		ref := xlsxColName(i) + strconv.Itoa(x.rowNum)
		if _, err := fmt.Fprintf(x.sheetW, `<c r="%s" t="inlineStr"><is><t xml:space="preserve">`, ref); err != nil {
			return err
		}
		if err := writeXMLEscaped(x.sheetW, val); err != nil {
			return err
		}
		if _, err := x.sheetW.WriteString(`</t></is></c>`); err != nil {
			return err
		}
	}
	_, err := x.sheetW.WriteString("</row>")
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
		return err
	}
	if err := x.sheetW.Flush(); err != nil {
		_ = x.zw.Close()
		return err
	}
	return x.zw.Close()
}

func writeZipText(zw *zip.Writer, name, content string) error {
	f, err := zw.Create(name)
	if err != nil {
		return err
	}
	_, err = io.WriteString(f, content)
	return err
}

func xlsxColName(index int) string {
	var buf [8]byte
	pos := len(buf)
	n := index + 1
	for n > 0 {
		n--
		pos--
		buf[pos] = byte('A' + n%26)
		n /= 26
	}
	return string(buf[pos:])
}

func xmlEscape(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	_ = writeXMLEscaped(&b, s)
	return b.String()
}

func writeXMLEscaped(w io.StringWriter, s string) error {
	for _, r := range s {
		switch r {
		case '&':
			if _, err := w.WriteString("&amp;"); err != nil {
				return err
			}
		case '<':
			if _, err := w.WriteString("&lt;"); err != nil {
				return err
			}
		case '>':
			if _, err := w.WriteString("&gt;"); err != nil {
				return err
			}
		case '"':
			if _, err := w.WriteString("&quot;"); err != nil {
				return err
			}
		case '\'':
			if _, err := w.WriteString("&apos;"); err != nil {
				return err
			}
		default:
			// Strip illegal XML 1.0 control characters.
			if r == 0x09 || r == 0x0A || r == 0x0D || (r >= 0x20 && r <= 0xD7FF) || (r >= 0xE000 && r <= 0xFFFD) || (r >= 0x10000 && r <= 0x10FFFF) {
				if _, err := w.WriteString(string(r)); err != nil {
					return err
				}
			}
		}
	}
	return nil
}
