'use strict';
const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const { BusinessRuleError } = require('../errors/AppError');
module.exports = async file => {
    try {
        const data = await fs.readFile(file.path);
        const ext = path.extname(file.filename).toLowerCase();
        if (ext === '.pdf') {
            if (file.mimetype !== 'application/pdf' || !data.subarray(0,5).equals(Buffer.from('%PDF-')) || !data.subarray(-1024).includes(Buffer.from('%%EOF'))) throw Error('Invalid PDF');
            return; // Private attachment only. No malware scanning claim.
        }
        const input = sharp(data, { limitInputPixels: 25_000_000, failOn:'warning', animated:true });
        const meta = await input.metadata();
        const formats = { '.jpg':'jpeg', '.jpeg':'jpeg', '.png':'png', '.webp':'webp', '.gif':'gif' };
        if (meta.format !== formats[ext] || file.mimetype !== `image/${meta.format}` || !meta.width || !meta.height || meta.width * meta.height * (meta.pages || 1) > 25_000_000) throw Error('Invalid image');
        // Decode/re-encode removes appended data, metadata and executable polyglots.
        const clean = await input.toFormat(meta.format).toBuffer();
        await fs.writeFile(file.path,clean); file.size=clean.length;
    } catch {
        await fs.unlink(file.path).catch(()=>{});
        throw new BusinessRuleError('Invalid or unsafe uploaded content.', 'INVALID_FILE_CONTENT');
    }
};
