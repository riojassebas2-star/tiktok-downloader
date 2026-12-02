const express = require('express');
const cors = require('cors');
const TikTokScraper = require('tiktok-scraper');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static('public'));

// Directorio temporal para archivos
const TEMP_DIR = '/tmp/tiktok-downloads';
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

// Configurar ffmpeg (Railway lo tiene instalado globalmente)
ffmpeg.setFfmpegPath('/usr/bin/ffmpeg');
ffmpeg.setFfprobePath('/usr/bin/ffprobe');

// Función para limpiar archivos temporales antiguos
function cleanupTempFiles() {
  const now = Date.now();
  fs.readdir(TEMP_DIR, (err, files) => {
    if (err) return;
    files.forEach(file => {
      const filePath = path.join(TEMP_DIR, file);
      fs.stat(filePath, (err, stats) => {
        if (err) return;
        // Borrar archivos de más de 1 hora
        if (now - stats.mtimeMs > 3600000) {
          fs.unlink(filePath, () => {});
        }
      });
    });
  });
}
// Limpiar cada 30 minutos
setInterval(cleanupTempFiles, 30 * 60 * 1000);

// --- ENDPOINTS ---

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Obtener info del video TikTok
app.post('/api/video-info', async (req, res) => {
  try {
    const { url } = req.body;
    
    if (!url || !url.includes('tiktok.com')) {
      return res.status(400).json({ error: 'URL de TikTok inválida' });
    }

    // Extraer video ID de la URL
    const videoMeta = await TikTokScraper.getVideoMeta(url, { hdVideo: true });
    
    res.json({
      id: videoMeta.collector[0]?.id,
      desc: videoMeta.collector[0]?.text,
      author: videoMeta.collector[0]?.authorMeta?.name,
      duration: videoMeta.collector[0]?.videoMeta?.duration,
      cover: videoMeta.collector[0]?.videoMeta?.coverUrl,
      playUrl: videoMeta.collector[0]?.videoMeta?.playUrl,
      downloadUrl: videoMeta.collector[0]?.videoMeta?.downloadAddr
    });
  } catch (error) {
    console.error('Error getting video info:', error);
    res.status(500).json({ error: 'No se pudo obtener info del video. ¿Es público?' });
  }
});

// Descargar video, quitar outro y convertir
app.post('/api/download', async (req, res) => {
  const { url, format, removeOutro } = req.body;
  const jobId = uuidv4();
  const workDir = path.join(TEMP_DIR, jobId);
  
  try {
    fs.mkdirSync(workDir, { recursive: true });

    // 1. Obtener metadata y URL de descarga directa
    const videoMeta = await TikTokScraper.getVideoMeta(url, { hdVideo: true });
    const videoData = videoMeta.collector[0];
    
    if (!videoData?.videoMeta?.playUrl) {
      throw new Error('No se encontró URL de video reproducible');
    }

    const videoUrl = videoData.videoMeta.playUrl;
    const originalName = `tiktok_${videoData.id}`;
    const inputPath = path.join(workDir, `${originalName}.mp4`);
    const outputPath = path.join(workDir, `${originalName}.${format}`);

    // 2. Descargar video
    console.log(`[${jobId}] Descargando video...`);
    await downloadFile(videoUrl, inputPath);

    // 3. Obtener duración y calcular recorte
    const metadata = await new Promise((resolve, reject) => {
      ffmpeg.ffprobe(inputPath, (err, data) => {
        if (err) return reject(err);
        resolve(data);
      });
    });
    
    const duration = metadata.format.duration;
    const outroDuration = 3; // segundos del outro típico de TikTok
    const cutDuration = Math.max(0, duration - outroDuration);
    const shouldTrim = removeOutro && cutDuration > 0;

    // 4. Procesar con ffmpeg (aplica recorte ANTES de convertir, para AMBOS formatos)
    console.log(`[${jobId}] Procesando (formato: ${format}, quitar outro: ${removeOutro}, recortar: ${shouldTrim})...`);
    
    await new Promise((resolve, reject) => {
      let command = ffmpeg(inputPath);

      // Aplicar recorte SI se pidió quitar outro (para MP4 Y MP3)
      if (shouldTrim) {
        command = command.setStartTime(0).setDuration(cutDuration);
        console.log(`[${jobId}] Recortando últimos ${outroDuration}s (duración final: ${cutDuration.toFixed(1)}s)`);
      }

      if (format === 'mp3') {
        // Convertir a MP3 (del video YA recortado si aplica)
        command = command
          .audioCodec('libmp3lame')
          .audioBitrate('192k')
          .format('mp3')
          .noVideo(); // Solo audio, más rápido
      } else {
        // Video MP4 - copiar codecs para velocidad (del video YA recortado si aplica)
        command = command
          .videoCodec('copy')
          .audioCodec('copy')
          .format('mp4');
      }

      command
        .output(outputPath)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });

    // 5. Enviar archivo
    console.log(`[${jobId}] Enviando archivo...`);
    const filename = `${originalName}.${format}`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', format === 'mp3' ? 'audio/mpeg' : 'video/mp4');
    
    const fileStream = fs.createReadStream(outputPath);
    fileStream.pipe(res);
    
    fileStream.on('end', () => {
      // Limpiar después de enviar
      setTimeout(() => {
        fs.rm(workDir, { recursive: true, force: true }, () => {});
      }, 5000);
    });

  } catch (error) {
    console.error(`[${jobId}] Error:`, error);
    fs.rm(workDir, { recursive: true, force: true }, () => {});
    
    if (!res.headersSent) {
      res.status(500).json({ 
        error: error.message || 'Error procesando el video',
        details: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  }
});

// Función helper para descargar archivo
function downloadFile(url, dest) {
  return new Promise(async (resolve, reject) => {
    try {
      const response = await axios({
        method: 'GET',
        url: url,
        responseType: 'stream',
        timeout: 120000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      
      const writer = fs.createWriteStream(dest);
      response.data.pipe(writer);
      
      writer.on('finish', resolve);
      writer.on('error', reject);
    } catch (error) {
      reject(error);
    }
  });
}

// Iniciar servidor
app.listen(PORT, () => {
  console.log(`🚀 Servidor corriendo en puerto ${PORT}`);
  console.log(`📁 Directorio temporal: ${TEMP_DIR}`);
});
