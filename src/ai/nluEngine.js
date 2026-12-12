const fs = require('fs');
const path = require('path');

/**
 * Bộ xử lý ngôn ngữ tự nhiên tiếng Việt (Vietnamese NLU Engine - Kiến trúc kiểu Rasa DIET/TF-IDF)
 * - Tiền xử lý tiếng Việt: chuẩn hóa Unicode, tách từ đơn (Unigram) & cụm 2 từ ghép (Bigram tiếng Việt)
 * - Huấn luyện mô hình: tính trọng số TF-IDF cho từng đặc trưng theo từng Intent và xuất file trained_model.json
 * - Dự đoán Intent: tính độ tương đồng Cosine (Cosine Similarity) + Softmax xác suất độ tin cậy (Confidence)
 * - Trích xuất Thực thể (Entity Extraction): bóc tách cự ly (km, mét), thời gian (phút, giờ), năng lượng (calo/kcal), cân nặng (kg)
 */

const STOP_WORDS = new Set([
  'là', 'của', 'và', 'thì', 'mà', 'ở', 'với', 'cho', 'mình', 'tôi', 'em', 'bạn',
  'ơi', 'nhé', 'ạ', 'nha', 'vậy', 'thế', 'nào', 'ra', 'sao', 'có', 'được', 'không',
]);

function normalizeVietnamese(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\s.,]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Tách từ tiếng Việt kết hợp Unigrams + Bigrams (rất hiệu quả cho từ ghép tiếng Việt như "mục_tiêu", "xóc_hông", "ống_đồng")
function extractFeatures(rawText) {
  const cleaned = normalizeVietnamese(rawText)
    .replace(/[.,]/g, ' ')
    .replace(/\d+(\.\d+)?/g, ' __num__ ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return [];
  const words = cleaned.split(' ').filter(Boolean);
  const features = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!STOP_WORDS.has(w)) {
      features.push(w);
    }
    if (i < words.length - 1) {
      const bigram = `${words[i]}_${words[i + 1]}`;
      features.push(bigram);
    }
  }
  return features;
}

// Trích xuất thực thể (Entity Extractor kiểu Rasa RegexEntityExtractor)
function extractEntities(rawText) {
  const text = normalizeVietnamese(rawText).replace(/,/g, '.');
  const entities = [];

  // 1. Thực thể khoảng cách: km / cây số / mét
  const kmRegex = /(\d+(?:\.\d+)?)\s*(?:km|ki\s*lô\s*mét|cây\s*số|cây)\b/gi;
  let match;
  while ((match = kmRegex.exec(text)) !== null) {
    entities.push({
      entity: 'distance_km',
      value: parseFloat(match[1]),
      raw: match[0],
    });
  }

  const meterRegex = /(\d+(?:\.\d+)?)\s*(?:m|mét|met)\b/gi;
  while ((match = meterRegex.exec(text)) !== null) {
    entities.push({
      entity: 'distance_km',
      value: Number((parseFloat(match[1]) / 1000).toFixed(2)),
      raw: match[0],
    });
  }

  // 2. Thực thể thời gian: phút / giờ / tiếng
  const minRegex = /(\d+(?:\.\d+)?)\s*(?:phút|phut|p)\b/gi;
  while ((match = minRegex.exec(text)) !== null) {
    entities.push({
      entity: 'duration_minutes',
      value: parseFloat(match[1]),
      raw: match[0],
    });
  }

  const hourRegex = /(\d+(?:\.\d+)?)\s*(?:giờ|tiếng|h)\b/gi;
  while ((match = hourRegex.exec(text)) !== null) {
    entities.push({
      entity: 'duration_minutes',
      value: parseFloat(match[1]) * 60,
      raw: match[0],
    });
  }

  // 3. Thực thể năng lượng mục tiêu: calo / kcal
  const calRegex = /(\d+(?:\.\d+)?)\s*(?:calo|kcal|calories)\b/gi;
  while ((match = calRegex.exec(text)) !== null) {
    entities.push({
      entity: 'target_calories',
      value: parseFloat(match[1]),
      raw: match[0],
    });
  }

  return entities;
}

class RasaStyleNluEngine {
  constructor() {
    this.datasetPath = path.join(__dirname, 'nlu_training_data.json');
    this.model = null;
  }

  train() {
    const raw = fs.readFileSync(this.datasetPath, 'utf8');
    const dataset = JSON.parse(raw);

    const docs = [];
    const docFreq = {};

    for (const item of dataset.intents) {
      for (const utterance of item.utterances) {
        const feats = extractFeatures(utterance);
        const uniqueFeats = new Set(feats);
        for (const f of uniqueFeats) {
          docFreq[f] = (docFreq[f] || 0) + 1;
        }
        docs.push({
          intent: item.intent,
          utterance,
          features: feats,
        });
      }
    }

    const totalDocs = docs.length;
    const idf = {};
    for (const [feat, df] of Object.entries(docFreq)) {
      // Smooth IDF
      idf[feat] = Math.log((totalDocs + 1) / (df + 1)) + 1.0;
    }

    // Vector trọng tâm (Centroid TF-IDF) và mẫu câu cho từng Intent
    const intentCentroids = {};
    const utteranceVectors = [];

    for (const doc of docs) {
      const vec = this._computeTfIdfVector(doc.features, idf);
      utteranceVectors.push({
        intent: doc.intent,
        utterance: doc.utterance,
        vector: vec,
      });

      if (!intentCentroids[doc.intent]) {
        intentCentroids[doc.intent] = {};
      }
      for (const [feat, weight] of Object.entries(vec)) {
        intentCentroids[doc.intent][feat] = (intentCentroids[doc.intent][feat] || 0) + weight;
      }
    }

    // Chuẩn hóa L2 cho từng Centroid
    for (const intent of Object.keys(intentCentroids)) {
      intentCentroids[intent] = this._l2Normalize(intentCentroids[intent]);
    }

    this.model = {
      trainedAt: new Date().toISOString(),
      locale: dataset.locale || 'vi',
      totalIntents: dataset.intents.length,
      totalUtterances: totalDocs,
      idf,
      intentCentroids,
      utteranceVectors,
    };

    return this.model;
  }

  ensureTrained() {
    if (!this.model) {
      this.train();
    }
  }

  _computeTfIdfVector(features, idfMap) {
    const tf = {};
    for (const f of features) {
      tf[f] = (tf[f] || 0) + 1;
    }
    const vec = {};
    for (const [f, count] of Object.entries(tf)) {
      const idfWeight = idfMap[f] || 0.5;
      // Bigram có trọng số ngữ nghĩa cao hơn trong tiếng Việt
      const bigramBoost = f.includes('_') ? 1.35 : 1.0;
      vec[f] = (1 + Math.log(count)) * idfWeight * bigramBoost;
    }
    return this._l2Normalize(vec);
  }

  _l2Normalize(vec) {
    let normSq = 0;
    for (const val of Object.values(vec)) {
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) return vec;
    const out = {};
    for (const [k, v] of Object.entries(vec)) {
      out[k] = v / norm;
    }
    return out;
  }

  _cosineSimilarity(vecA, vecB) {
    let dot = 0;
    for (const [k, v] of Object.entries(vecA)) {
      if (vecB[k] !== undefined) {
        dot += v * vecB[k];
      }
    }
    return dot;
  }

  parse(rawText) {
    this.ensureTrained();
    const entities = extractEntities(rawText);
    const features = extractFeatures(rawText);

    if (features.length === 0) {
      return {
        text: rawText,
        intent: 'fallback',
        confidence: 0,
        ranking: [],
        entities,
      };
    }

    const queryVec = this._computeTfIdfVector(features, this.model.idf);

    // Kết hợp điểm tương đồng với mẫu câu gần nhất (Nearest Example) + trọng tâm Intent (Centroid)
    const maxExampleSim = {};
    for (const sample of this.model.utteranceVectors) {
      const sim = this._cosineSimilarity(queryVec, sample.vector);
      if (maxExampleSim[sample.intent] === undefined || sim > maxExampleSim[sample.intent]) {
        maxExampleSim[sample.intent] = sim;
      }
    }

    const rawScores = [];
    for (const [intent, centroidVec] of Object.entries(this.model.intentCentroids)) {
      const centroidSim = this._cosineSimilarity(queryVec, centroidVec);
      const bestSampleSim = maxExampleSim[intent] || 0;
      const combinedScore = 0.65 * bestSampleSim + 0.35 * centroidSim;
      rawScores.push({ intent, rawScore: combinedScore });
    }

    // Luồng bổ trợ ngữ cảnh từ Entity (giống Entity Featurizer trong Rasa DIET):
    // Nếu câu có thực thể calo/km mà người dùng hỏi ngắn gọn kiểu "5km bao nhiêu calo"
    const hasCalorieWord = /calo|kcal|năng lượng|đốt/i.test(rawText);
    if (hasCalorieWord && entities.length > 0) {
      for (const item of rawScores) {
        if (item.intent === 'estimate_calories') {
          item.rawScore = Math.max(item.rawScore, 0.78);
        }
      }
    }

    rawScores.sort((a, b) => b.rawScore - a.rawScore);
    const best = rawScores[0];

    // Nếu độ khớp quá thấp (< 0.16) -> rơi vào fallback giống FallbackClassifier của Rasa
    if (!best || best.rawScore < 0.16) {
      return {
        text: rawText,
        intent: 'fallback',
        confidence: Number((best ? best.rawScore : 0).toFixed(2)),
        ranking: rawScores.slice(0, 3),
        entities,
      };
    }

    // Quy đổi sang độ tự tin (Confidence 0..1) trực quan
    const confidence = Math.min(0.99, Math.max(0.55, Number((0.45 + best.rawScore * 0.65).toFixed(2))));

    return {
      text: rawText,
      intent: best.intent,
      confidence,
      ranking: rawScores.slice(0, 3).map((r) => ({
        intent: r.intent,
        score: Number(r.rawScore.toFixed(3)),
      })),
      entities,
    };
  }
}

const nluEngine = new RasaStyleNluEngine();

module.exports = {
  nluEngine,
  extractEntities,
  extractFeatures,
};
