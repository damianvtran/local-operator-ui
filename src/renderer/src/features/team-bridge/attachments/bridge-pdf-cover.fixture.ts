// Synthetic PDF 1.4, ASCII by construction so cross-reference offsets are
// stable. Page 1 has a blue block; page 2 and the annotation appearance are
// red at that same point, making a blue sample sensitive to both mistakes.
export function pdfCoverFixture(
	mediaBox = "0 0 600 800",
): Uint8Array<ArrayBuffer> {
	const stream = (body: string, dictionary = "") =>
		`<< /Length ${body.length} ${dictionary} >>\nstream\n${body}\nendstream`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [${mediaBox}] /Resources << /Font << /F1 7 0 R >> >> /Contents 5 0 R /Annots [8 0 R 10 0 R] >>`,
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 6 0 R >>",
		stream(
			"0 0 1 rg 150 200 300 400 re f\n0 g BT /F1 30 Tf 150 690 Td (Synthetic cover) Tj ET",
		),
		stream("1 0 0 rg 150 200 300 400 re f"),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Type /Annot /Subtype /Square /Rect [150 200 450 600] /AP << /N 9 0 R >> >>",
		stream(
			"1 0 0 rg 0 0 300 400 re f",
			"/Type /XObject /Subtype /Form /BBox [0 0 300 400] /Resources << >>",
		),
		"<< /Type /Annot /Subtype /Link /Rect [150 200 450 600] /A << /S /URI /URI (https://pdf-cover-fixture.invalid/) >> >>",
	];
	let pdf = "%PDF-1.4\n";
	const xref = ["0000000000 65535 f "];
	objects.forEach((object, index) => {
		xref.push(`${String(pdf.length).padStart(10, "0")} 00000 n `);
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
	});
	const offset = pdf.length;
	pdf += `xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`;
	return new TextEncoder().encode(pdf);
}
