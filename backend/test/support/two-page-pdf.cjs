// The red landscape page and blue portrait page make page selection observable.
function twoPagePdf() {
    function stream(drawing) {
        return '<< /Length ' + drawing.length + ' >>\nstream\n' + drawing + '\nendstream';
    }
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << >> /Contents 4 0 R >>',
        stream('1 0 0 rg 0 0 200 100 re f'),
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 200] /Resources << >> /Contents 6 0 R >>',
        stream('0 0 1 rg 0 0 100 200 re f')
    ];
    let file = '%PDF-1.4\n';
    const offsets = [];
    for (const [i, object] of objects.entries()) {
        offsets.push(file.length);
        file += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
    }
    const xref = file.length;
    file += 'xref\n0 7\n0000000000 65535 f \n';
    for (const offset of offsets) file += String(offset).padStart(10, '0') + ' 00000 n \n';
    return Buffer.from(file + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

module.exports = twoPagePdf;
