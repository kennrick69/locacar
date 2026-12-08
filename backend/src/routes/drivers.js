const express = require('express');
const pool = require('../config/database');
const { auth, driverOnly, adminOnly } = require('../middleware/auth');
const { upload, setUploadDir, processUpload } = require('../middleware/upload');
const { sendEmail, notifyAdmin } = require('../utils/email');
const { runReconciliacao } = require('../services/ReconciliacaoService');

const router = express.Router();

// Escape HTML defensivo — usado em emails/PDFs que recebem input livre
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  })[c]);
}

// Suaviza spam de log quando DB cai (notifyAdmin é fire-and-forget)
let _notifyFailCount = 0;

/**
 * Notifica o admin sobre ação do motorista que aguarda aprovação.
 * IMPORTANTE: descricaoHtml deve ser texto plano OU HTML controlado pelo
 * servidor (não pode conter input direto do motorista sem escape — use
 * escapeHtml() no input antes de concatenar).
 */
function notifyAdminAcaoMotorista(userId, acaoCurta, descricaoHtml) {
  if (!process.env.RESEND_API_KEY) return;
  pool.query('SELECT nome FROM users WHERE id = $1', [userId])
    .then(r => {
      const nome = escapeHtml(r.rows[0]?.nome || `Motorista #${userId}`);
      const acaoSafe = escapeHtml(acaoCurta);
      notifyAdmin({
        subject: `[IMP Locadora] ${nome} ${acaoSafe}`,
        html: `
          <h2>Ação aguardando sua aprovação</h2>
          <p><strong>${nome}</strong> ${descricaoHtml}</p>
          <p>Acesse o painel admin para revisar.</p>
        `,
      });
      _notifyFailCount = 0;
    })
    .catch(err => {
      _notifyFailCount++;
      // log só 1ª falha e a cada 100ª (evita poluir log quando DB cai)
      if (_notifyFailCount === 1 || _notifyFailCount % 100 === 0) {
        console.warn(`[NOTIFY ADMIN] busca nome falhou (${_notifyFailCount}x):`, err.message);
      }
    });
}

// ========================================================
//  ROTAS DO MOTORISTA
// ========================================================

/**
 * GET /api/drivers/me
 * Perfil completo do motorista logado
 */
router.get('/me', auth, driverOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        c.marca as car_marca, c.modelo as car_modelo, c.placa as car_placa,
        c.valor_semanal as car_valor_semanal, c.valor_caucao as car_valor_caucao,
        c.foto_url as car_foto_url
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      WHERE dp.user_id = $1
    `, [req.user.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Perfil não encontrado' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao buscar perfil:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * GET /api/drivers/me/documents
 * Lista documentos do motorista
 */
router.get('/me/documents', auth, driverOnly, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM documents WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Erro ao listar documentos:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/me/car-interest
 * Motorista seleciona/altera veículo de interesse
 */
router.patch('/me/car-interest', auth, driverOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    const { car_id } = req.body;
    if (!car_id) return res.status(400).json({ error: 'car_id é obrigatório' });

    await client.query('BEGIN');

    // Verifica se carro existe e está disponível
    const car = await client.query('SELECT id, marca, modelo, placa, valor_semanal, valor_caucao FROM cars WHERE id = $1 AND disponivel = true', [car_id]);
    if (car.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Veículo não encontrado ou indisponível' });
    }

    // Libera carro anterior se houver
    const prev = await client.query('SELECT car_id FROM driver_profiles WHERE user_id = $1', [req.user.id]);
    const prevCarId = prev.rows[0]?.car_id;
    if (prevCarId && prevCarId !== parseInt(car_id)) {
      await client.query('UPDATE cars SET disponivel = true, updated_at = NOW() WHERE id = $1', [prevCarId]);
    }

    // Atribui carro diretamente (sem precisar de aprovação admin)
    await client.query(
      'UPDATE driver_profiles SET car_id = $1, car_interesse_id = $1, updated_at = NOW() WHERE user_id = $2',
      [car_id, req.user.id]
    );

    // Marca carro como indisponível
    await client.query('UPDATE cars SET disponivel = false, updated_at = NOW() WHERE id = $1', [car_id]);

    await client.query('COMMIT');
    res.json({ ok: true, car: car.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao atribuir veículo:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/me/documents
 * Upload de documento (CNH, comprovante, selfie, contrato)
 * Query: ?tipo=cnh|comprovante|selfie|perfil_app|contrato
 */
router.post('/me/documents',
  auth, driverOnly,
  setUploadDir('documents'),
  upload.single('arquivo'),
  async (req, res) => {
    try {
      const tipo = req.query.tipo || req.body.tipo;
      if (!tipo) {
        return res.status(400).json({ error: 'Tipo do documento é obrigatório (?tipo=cnh|comprovante|selfie|perfil_app|contrato)' });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo enviado' });
      }

      // Verificar se existe documento fixado desse tipo (admin travou)
      const fixadoCheck = await pool.query(
        'SELECT id FROM documents WHERE user_id = $1 AND tipo = $2 AND fixado = true LIMIT 1',
        [req.user.id, tipo]
      );
      if (fixadoCheck.rows.length > 0) {
        return res.status(403).json({ error: 'Este documento foi fixado pelo administrador e não pode ser substituído.' });
      }

      const caminho = await processUpload(req.file, 'documents') || `/uploads/documents/${req.file.filename}`;
      const descricao = req.body.descricao || null;

      // Salva na tabela documents
      const result = await pool.query(`
        INSERT INTO documents (user_id, tipo, nome_arquivo, caminho, mime_type, tamanho, descricao)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *
      `, [req.user.id, tipo, req.file.originalname, caminho, req.file.mimetype, req.file.size, descricao]);

      // Atualiza URL no perfil do motorista
      const fieldMap = {
        cnh: 'cnh_url',
        comprovante: 'comprovante_url',
        selfie: 'selfie_url',
        perfil_app: 'perfil_app_url',
        contrato: 'contrato_url',
      };

      if (fieldMap[tipo]) {
        await pool.query(`
          UPDATE driver_profiles SET ${fieldMap[tipo]} = $1, updated_at = NOW()
          WHERE user_id = $2
        `, [caminho, req.user.id]);
      }

      // Se todos os docs obrigatórios foram enviados, atualiza status
      const profile = await pool.query(
        'SELECT cnh_url, comprovante_url, selfie_url, perfil_app_url FROM driver_profiles WHERE user_id = $1',
        [req.user.id]
      );

      if (profile.rows[0]) {
        const p = profile.rows[0];
        // Selfie é enviada na fase do contrato, não no cadastro
        if (p.cnh_url && p.comprovante_url && p.perfil_app_url) {
          const upd = await pool.query(`
            UPDATE driver_profiles SET status = 'em_analise', updated_at = NOW()
            WHERE user_id = $1 AND status = 'pendente'
            RETURNING id
          `, [req.user.id]);

          if (upd.rowCount > 0) {
            notifyAdminAcaoMotorista(req.user.id, 'enviou documentos para aprovação',
              'enviou os documentos do cadastro (CNH, comprovante de endereço e print do Uber/99) e o status mudou para <strong>em análise</strong>.');
          }
        }
      }

      // Notifica admin se foi upload de selfie (segurando documento)
      if (tipo === 'selfie') {
        notifyAdminAcaoMotorista(req.user.id, 'enviou selfie para aprovação',
          'enviou a <strong>selfie segurando o documento</strong> e está aguardando sua confirmação.');
      }

      res.status(201).json(result.rows[0]);
    } catch (err) {
      console.error('Erro no upload:', err);
      res.status(500).json({ error: 'Erro interno' });
    }
  }
);

/**
 * POST /api/drivers/me/contrato
 * Upload do contrato Gov.br (PDF)
 */
router.post('/me/contrato',
  auth, driverOnly,
  setUploadDir('contratos'),
  upload.single('contrato'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo enviado' });
      }

      // Aceita PDF e imagem (motorista pode fotografar o contrato assinado)
      const isPdf = req.file.mimetype === 'application/pdf';

      // Verificar se contrato está fixado
      const fixadoCheck = await pool.query(
        'SELECT id FROM documents WHERE user_id = $1 AND tipo = $2 AND fixado = true LIMIT 1',
        [req.user.id, 'contrato']
      );
      if (fixadoCheck.rows.length > 0) {
        return res.status(403).json({ error: 'O contrato foi fixado pelo administrador e não pode ser substituído.' });
      }

      // Lê buffer ANTES do processUpload (Cloudinary deleta o arquivo local após upload)
      let sigResult = null;
      if (isPdf) {
        const fs = require('fs');
        try {
          const pdfBuffer = fs.readFileSync(req.file.path);
          const { verificarAssinatura } = require('../utils/verifyPdfSignature');
          const userRes = await pool.query('SELECT nome, cpf FROM users WHERE id = $1', [req.user.id]);
          sigResult = verificarAssinatura(pdfBuffer, userRes.rows[0] || {});
          console.log('[CONTRATO UPLOAD] Assinatura:', JSON.stringify(sigResult, null, 2));
        } catch (e) {
          console.warn('[CONTRATO UPLOAD] Não foi possível verificar assinatura:', e.message);
        }
      }

      const caminho = await processUpload(req.file, 'contratos') || `/uploads/contratos/${req.file.filename}`;

      // Salva doc
      await pool.query(`
        INSERT INTO documents (user_id, tipo, nome_arquivo, caminho, mime_type, tamanho)
        VALUES ($1, 'contrato', $2, $3, $4, $5)
      `, [req.user.id, req.file.originalname, caminho, req.file.mimetype, req.file.size]);

      // Atualiza perfil
      await pool.query(`
        UPDATE driver_profiles SET contrato_url = $1, updated_at = NOW()
        WHERE user_id = $2
      `, [caminho, req.user.id]);

      notifyAdminAcaoMotorista(req.user.id, 'enviou contrato assinado para confirmação',
        'fez upload do <strong>contrato assinado</strong> e está aguardando sua confirmação para prosseguir.');

      res.json({
        message: 'Contrato enviado com sucesso',
        caminho,
        assinatura: sigResult,
      });
    } catch (err) {
      console.error('Erro no upload contrato:', err);
      res.status(500).json({ error: 'Erro interno' });
    }
  }
);

/**
 * POST /api/drivers/me/generate-contract
 * Motorista gera seu próprio contrato após completar todas as etapas e aceitar LGPD
 */
router.post('/me/generate-contract', auth, driverOnly, async (req, res) => {
  try {
    const driverRes = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        COALESCE(c.marca, ci.marca) as car_marca,
        COALESCE(c.modelo, ci.modelo) as car_modelo,
        COALESCE(c.placa, ci.placa) as car_placa,
        COALESCE(c.cor, ci.cor) as car_cor,
        COALESCE(c.ano, ci.ano) as car_ano,
        COALESCE(c.valor_semanal, ci.valor_semanal) as valor_semanal,
        COALESCE(c.valor_caucao, ci.valor_caucao) as valor_caucao,
        COALESCE(c.renavam, ci.renavam) as car_renavam
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      LEFT JOIN cars ci ON ci.id = dp.car_interesse_id
      WHERE dp.user_id = $1
    `, [req.user.id]);

    if (driverRes.rows.length === 0) return res.status(404).json({ error: 'Perfil não encontrado' });
    const driver = driverRes.rows[0];

    // Validações de pré-requisitos
    if (!driver.car_id && !driver.car_interesse_id) return res.status(400).json({ error: 'Nenhum veículo selecionado' });
    if (!driver.nome || !driver.cpf) return res.status(400).json({ error: 'Complete seus dados pessoais primeiro' });

    // Busca dados do locador (settings)
    const settingsRes = await pool.query("SELECT chave, valor FROM settings WHERE chave LIKE 'locador_%'");
    const settings = {};
    settingsRes.rows.forEach(r => { settings[r.chave] = r.valor; });

    const { valorPorExtenso } = require('../utils/numberToWords');
    const { gerarContrato } = require('../services/ContratoService');

    const valorSemanal = parseFloat(driver.valor_semanal || 0);
    const valorCaucao = parseFloat(driver.valor_caucao || 0);

    const data = {
      locador_nome: settings.locador_nome || 'NOME DO LOCADOR',
      locador_cpf: settings.locador_cpf || '_______________',
      locador_endereco: settings.locador_endereco || '_______________',
      locador_email: settings.locador_email || '_______________',
      locatario_nome: driver.nome,
      locatario_cpf: driver.cpf,
      locatario_endereco: driver.endereco_completo || '_______________',
      veiculo_marca_modelo: (driver.car_marca || '') + ' ' + (driver.car_modelo || ''),
      veiculo_cor: driver.car_cor || '_______________',
      veiculo_ano: driver.car_ano ? String(driver.car_ano) : '_______________',
      veiculo_placa: driver.car_placa || '_______________',
      veiculo_renavam: driver.car_renavam || '_______________',
      valor_semanal: valorSemanal.toFixed(2).replace('.', ','),
      valor_semanal_extenso: valorPorExtenso(valorSemanal),
      dia_pagamento: driver.dia_cobranca || 'quinta',
      valor_caucao: valorCaucao.toFixed(2).replace('.', ','),
      valor_caucao_extenso: valorPorExtenso(valorCaucao),
      cidade_comarca: settings.locador_cidade || 'JARAGUA DO SUL - SC',
      data_contrato: new Date().toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' }),
    };

    const clausesRes = await pool.query('SELECT titulo, conteudo FROM contract_clauses WHERE ativo = true ORDER BY ordem');
    if (clausesRes.rows.length === 0) {
      return res.status(400).json({ error: 'Cláusulas do contrato ainda não foram configuradas. Aguarde o administrador.' });
    }

    const buffer = await gerarContrato(data, clausesRes.rows);

    // Salva o arquivo
    const fs = require('fs');
    const pathMod = require('path');
    const uploadsDir = process.env.UPLOADS_DIR
      ? pathMod.join(process.env.UPLOADS_DIR, 'contracts')
      : pathMod.join(__dirname, '..', '..', 'uploads', 'contracts');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

    const fileName = `contrato_${driver.id}_${Date.now()}.pdf`;
    const filePath = pathMod.join(uploadsDir, fileName);
    fs.writeFileSync(filePath, buffer);

    const nomeArq = `contrato_${driver.nome?.replace(/\s+/g, '_')}.pdf`;

    // Tenta enviar para Cloudinary
    const { uploadToCloud, isConfigured: isCloudConfigured } = require('../utils/cloudinary');
    let caminho = `/uploads/contracts/${fileName}`;
    if (isCloudConfigured()) {
      const cloudUrl = await uploadToCloud(filePath, 'contracts');
      if (cloudUrl) caminho = cloudUrl;
    }

    // Salva na tabela documents
    await pool.query(`
      INSERT INTO documents (user_id, tipo, nome_arquivo, caminho, mime_type, tamanho)
      VALUES ($1, 'contrato_gerado', $2, $3, 'application/pdf', $4)
    `, [req.user.id, nomeArq, caminho, buffer.length]);

    // Envia PDF por email em background
    if (driver.email && process.env.RESEND_API_KEY) {
      const { sendEmail } = require('../utils/email');
      const veiculo = [driver.car_marca, driver.car_modelo, driver.car_placa].filter(Boolean).join(' ');
      sendEmail({
        to: driver.email,
        subject: 'IMP Locadora - Seu Contrato de Locação',
        html: `
          <h2>Olá ${driver.nome}!</h2>
          <p>Seu contrato de locação do veículo <strong>${veiculo}</strong> está em anexo.</p>
          <h3>Instruções para assinatura digital:</h3>
          <ol>
            <li>Baixe o PDF anexo</li>
            <li>Acesse <a href="https://assinador.iti.br">assinador.iti.br</a> ou use o app <strong>Gov.br</strong></li>
            <li>Faça login com sua conta Gov.br (nível Prata ou Ouro)</li>
            <li>Selecione o PDF do contrato e assine digitalmente</li>
            <li>Volte ao sistema e faça upload do contrato assinado</li>
          </ol>
          <p>Qualquer dúvida, entre em contato!</p>
          <p><strong>IMP Locadora</strong></p>
        `,
        attachment: { filename: nomeArq, buffer, mime: 'application/pdf' },
      }).then(() => {
        console.log(`[CONTRATO] Email enviado para ${driver.email}`);
      }).catch(emailErr => {
        console.error('[CONTRATO] Erro email:', emailErr.message);
      });
    }

    // Envia PDF como resposta
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nomeArq}"`);
    res.send(buffer);
  } catch (err) {
    console.error('Erro ao gerar contrato pelo motorista:', err);
    res.status(500).json({ error: 'Erro ao gerar contrato' });
  }
});

// ========================================================
//  COBRANÇAS SEMANAIS (DÉBITOS)
// ========================================================

/**
 * GET /api/drivers/me/charges
 * Lista cobranças semanais do motorista
 */
router.get('/me/charges', auth, driverOnly, async (req, res) => {
  try {
    const profile = await pool.query(
      'SELECT id FROM driver_profiles WHERE user_id = $1',
      [req.user.id]
    );
    if (profile.rows.length === 0) {
      return res.status(404).json({ error: 'Perfil não encontrado' });
    }

    const driverId = profile.rows[0].id;

    const result = await pool.query(`
      SELECT wc.*,
        COALESCE(
          (SELECT json_agg(a.*) FROM abatimentos a WHERE a.charge_id = wc.id),
          '[]'
        ) as abatimentos_lista,
        COALESCE(
          (SELECT json_agg(ac.*) FROM acrescimos ac WHERE ac.charge_id = wc.id),
          '[]'
        ) as acrescimos_lista,
        GREATEST(
          COALESCE(wc.valor_pago_total, 0),
          COALESCE((SELECT SUM(pe.valor_pago) FROM payment_entries pe WHERE pe.charge_id = wc.id), 0),
          COALESCE((SELECT SUM(p.valor) FROM payments p WHERE p.charge_id = wc.id AND p.status = 'pago'), 0)
        ) as total_pago
      FROM weekly_charges wc
      WHERE wc.driver_id = $1
      ORDER BY wc.semana_ref DESC
    `, [driverId]);

    res.json(result.rows);
  } catch (err) {
    console.error('Erro ao listar cobranças:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * GET /api/drivers/me/charges/current
 * Cobrança da semana atual
 */
router.get('/me/charges/current', auth, driverOnly, async (req, res) => {
  try {
    const profile = await pool.query(
      'SELECT id FROM driver_profiles WHERE user_id = $1',
      [req.user.id]
    );
    if (profile.rows.length === 0) {
      return res.status(404).json({ error: 'Perfil não encontrado' });
    }

    const driverId = profile.rows[0].id;

    // Busca cobrança mais recente não paga
    const result = await pool.query(`
      SELECT wc.*,
        COALESCE(
          (SELECT json_agg(a.* ORDER BY a.created_at DESC) FROM abatimentos a WHERE a.charge_id = wc.id),
          '[]'
        ) as abatimentos_lista
      FROM weekly_charges wc
      WHERE wc.driver_id = $1 AND wc.pago = false
      ORDER BY wc.semana_ref DESC
      LIMIT 1
    `, [driverId]);

    if (result.rows.length === 0) {
      return res.json(null);
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao buscar cobrança atual:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * GET /api/drivers/me/charges/:id
 * Detalhe de uma cobrança
 */
router.get('/me/charges/:id', auth, driverOnly, async (req, res) => {
  try {
    const profile = await pool.query(
      'SELECT id FROM driver_profiles WHERE user_id = $1',
      [req.user.id]
    );
    if (profile.rows.length === 0) {
      return res.status(404).json({ error: 'Perfil não encontrado' });
    }

    const result = await pool.query(`
      SELECT wc.*,
        COALESCE(
          (SELECT json_agg(a.* ORDER BY a.created_at DESC) FROM abatimentos a WHERE a.charge_id = wc.id),
          '[]'
        ) as abatimentos_lista
      FROM weekly_charges wc
      WHERE wc.id = $1 AND wc.driver_id = $2
    `, [req.params.id, profile.rows[0].id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Cobrança não encontrada' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao buscar cobrança:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * GET /api/drivers/me/balance
 * Saldo/crédito acumulado do motorista
 */
router.get('/me/balance', auth, driverOnly, async (req, res) => {
  try {
    const profile = await pool.query(
      'SELECT id FROM driver_profiles WHERE user_id = $1',
      [req.user.id]
    );
    if (profile.rows.length === 0) {
      return res.status(404).json({ error: 'Perfil não encontrado' });
    }

    const driverId = profile.rows[0].id;

    // Total cobrado, pago, saldo devedor
    // FIX 2026-07-09 v2: credito_disponivel = sobrepagamento em pagas MENOS o
    // que já foi propagado (via credito_anterior legado OU payment_entries com
    // origem_charge_id no modelo novo)
    const stats = await pool.query(`
      SELECT
        -- FIX 2026-12-08: cobrança com vencimento futuro (semana_ref > hoje, BRT) não é dívida.
        COALESCE(SUM(CASE WHEN pago = true OR semana_ref <= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date OR COALESCE(valor_pago_total, 0) > 0 THEN valor_final ELSE 0 END), 0) as total_cobrado,
        COALESCE(SUM(COALESCE(valor_pago_total, 0)), 0) as total_pago,
        COALESCE(SUM(CASE WHEN pago = false AND (semana_ref <= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date OR COALESCE(valor_pago_total, 0) > 0) THEN GREATEST(valor_final - COALESCE(valor_pago_total, 0), 0) ELSE 0 END), 0) as saldo_devedor,
        COALESCE(SUM(CASE WHEN pago = false AND semana_ref > (NOW() AT TIME ZONE 'America/Sao_Paulo')::date AND COALESCE(valor_pago_total, 0) = 0 THEN valor_final ELSE 0 END), 0) as saldo_futuro,
        COUNT(CASE WHEN pago = false AND semana_ref > (NOW() AT TIME ZONE 'America/Sao_Paulo')::date AND COALESCE(valor_pago_total, 0) = 0 THEN 1 END) as semanas_futuras,
        GREATEST(
          COALESCE(SUM(CASE WHEN pago = true AND valor_pago_total > valor_final + 0.01 THEN valor_pago_total - valor_final ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN credito_anterior < 0 THEN -credito_anterior ELSE 0 END), 0)
          - COALESCE((SELECT SUM(valor_pago) FROM payment_entries pe WHERE pe.driver_id = $1 AND pe.origem_charge_id IS NOT NULL), 0),
          0
        ) as credito_disponivel,
        COALESCE(SUM(multa), 0) as total_multas,
        COALESCE(SUM(abatimentos), 0) as total_abatimentos,
        COUNT(*) as total_semanas,
        COUNT(CASE WHEN pago = false AND (semana_ref <= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date OR COALESCE(valor_pago_total, 0) > 0) THEN 1 END) as semanas_pendentes
      FROM weekly_charges
      WHERE driver_id = $1
    `, [driverId]);

    const balance = stats.rows[0];

    // Fallback: se valor_pago_total não está populado, calcula via payment_entries
    if (parseFloat(balance.total_pago) === 0) {
      const entriesTotal = await pool.query(`
        SELECT COALESCE(SUM(pe.valor_pago), 0) as total
        FROM payment_entries pe
        WHERE pe.driver_id = $1
      `, [driverId]);
      const paymentsTotal = await pool.query(`
        SELECT COALESCE(SUM(p.valor), 0) as total
        FROM payments p
        WHERE p.driver_id = $1 AND p.status = 'pago' AND p.tipo = 'semanal'
      `, [driverId]);
      balance.total_pago = Math.max(parseFloat(entriesTotal.rows[0].total), parseFloat(paymentsTotal.rows[0].total));
      balance.saldo_devedor = Math.max(parseFloat(balance.total_cobrado) - parseFloat(balance.total_pago), 0);
    }

    res.json(balance);
  } catch (err) {
    console.error('Erro ao calcular saldo:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// ========================================================
//  ABATIMENTOS
// ========================================================

/**
 * POST /api/drivers/me/charges/:chargeId/abatimentos
 * Solicitar abatimento com upload de nota
 */
router.post('/me/charges/:chargeId/abatimentos',
  auth, driverOnly,
  setUploadDir('notas'),
  upload.single('nota'),
  async (req, res) => {
    try {
      const { descricao, valor } = req.body;
      const { chargeId } = req.params;

      const valorAbate = parseFloat(valor);
      if (!valor || isNaN(valorAbate) || valorAbate <= 0) {
        return res.status(400).json({ error: 'Valor do abatimento é obrigatório e deve ser positivo' });
      }

      // Verifica se a cobrança pertence ao motorista
      const profile = await pool.query(
        'SELECT id FROM driver_profiles WHERE user_id = $1',
        [req.user.id]
      );
      const driverId = profile.rows[0].id;

      const charge = await pool.query(
        'SELECT id, pago, valor_final FROM weekly_charges WHERE id = $1 AND driver_id = $2',
        [chargeId, driverId]
      );

      if (charge.rows.length === 0) {
        return res.status(404).json({ error: 'Cobrança não encontrada' });
      }

      if (charge.rows[0].pago) {
        return res.status(400).json({ error: 'Esta cobrança já foi paga' });
      }

      // Teto: abatimento não pode ser maior que a própria cobrança
      const valorFinal = parseFloat(charge.rows[0].valor_final);
      if (!isNaN(valorFinal) && valorFinal > 0 && valorAbate > valorFinal) {
        return res.status(400).json({
          error: `Abatimento não pode ser maior que o valor da cobrança (R$ ${valorFinal.toFixed(2)})`
        });
      }

      const notaUrl = req.file ? (await processUpload(req.file, 'notas') || `/uploads/notas/${req.file.filename}`) : null;

      const result = await pool.query(`
        INSERT INTO abatimentos (charge_id, driver_id, descricao, valor, nota_url)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING *
      `, [chargeId, driverId, descricao || null, parseFloat(valor), notaUrl]);

      const valorFmt = parseFloat(valor).toFixed(2).replace('.', ',');
      const desc = descricao ? ` (${escapeHtml(descricao)})` : '';
      notifyAdminAcaoMotorista(req.user.id, 'solicitou manutenção (abatimento) para aprovação',
        `solicitou um abatimento de <strong>R$ ${valorFmt}</strong>${desc} aguardando sua aprovação.`);

      res.status(201).json(result.rows[0]);
    } catch (err) {
      console.error('Erro ao criar abatimento:', err);
      res.status(500).json({ error: 'Erro interno' });
    }
  }
);

// ========================================================
//  PAGAMENTOS DO MOTORISTA
// ========================================================

/**
 * GET /api/drivers/me/payments
 * Histórico UNIFICADO de pagamentos (MP + manuais registrados pelo admin)
 */
router.get('/me/payments', auth, driverOnly, async (req, res) => {
  try {
    const profile = await pool.query('SELECT id FROM driver_profiles WHERE user_id = $1', [req.user.id]);
    if (profile.rows.length === 0) return res.status(404).json({ error: 'Perfil não encontrado' });
    const driverId = profile.rows[0].id;

    // Pagamentos via Mercado Pago (tabela payments)
    const mpPayments = await pool.query(`
      SELECT p.id, p.tipo, p.metodo, p.valor as valor_pago, p.valor_total,
             p.status, p.data_pagamento, p.created_at, p.parcelas, p.justificativa,
             wc.semana_ref,
             'mp' as origem
      FROM payments p
      LEFT JOIN weekly_charges wc ON wc.id = p.charge_id
      WHERE p.user_id = $1
      ORDER BY p.created_at DESC
    `, [req.user.id]);

    // Pagamentos manuais registrados pelo admin (tabela payment_entries)
    const manualPayments = await pool.query(`
      SELECT pe.id, 'semanal' as tipo, 'manual' as metodo, pe.valor_pago,
             pe.valor_pago as valor_total, 'pago' as status,
             pe.data_pagamento, pe.created_at, 1 as parcelas, pe.observacoes as justificativa,
             wc.semana_ref,
             'admin' as origem
      FROM payment_entries pe
      LEFT JOIN weekly_charges wc ON wc.id = pe.charge_id
      WHERE pe.driver_id = $1
      ORDER BY pe.data_pagamento DESC
    `, [driverId]);

    // Combina e ordena por data (mais recente primeiro)
    const all = [...mpPayments.rows, ...manualPayments.rows]
      .sort((a, b) => new Date(b.data_pagamento || b.created_at) - new Date(a.data_pagamento || a.created_at));

    res.json(all);
  } catch (err) {
    console.error('Erro ao listar pagamentos:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// ========================================================
//  ROTAS ADMIN - GESTÃO DE MOTORISTAS (usadas na Etapa 3)
// ========================================================

/**
 * POST /api/drivers/admin-create - Admin: cadastrar motorista manualmente
 */
router.post('/admin-create', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { nome, email, cpf, telefone, car_id, data_inicio, data_fim, observacoes, dia_cobranca } = req.body;

    if (!nome || !cpf) {
      return res.status(400).json({ error: 'Nome e CPF são obrigatórios' });
    }

    // Verifica se CPF já existe
    const cpfCheck = await client.query('SELECT id FROM users WHERE cpf = $1', [cpf]);
    if (cpfCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'CPF já cadastrado' });
    }

    // Cria user (senha = token = 6 primeiros do CPF)
    const bcrypt = require('bcryptjs');
    const cpfClean = cpf.replace(/\D/g, '');
    const tokenExterno = cpfClean.substring(0, 6);
    const senhaHash = await bcrypt.hash(tokenExterno, 10);
    const emailFinal = email || `motorista_${cpfClean}@implocadora.temp`;

    const userResult = await client.query(`
      INSERT INTO users (nome, email, senha_hash, cpf, telefone, role)
      VALUES ($1, $2, $3, $4, $5, 'motorista')
      RETURNING id, nome, email, cpf, telefone, role
    `, [nome, emailFinal, senhaHash, cpf, telefone || null]);

    const user = userResult.rows[0];

    // Cria perfil de motorista já ativo
    const profileResult = await client.query(`
      INSERT INTO driver_profiles (user_id, car_id, status, token_externo, contrato_confirmado, data_inicio, motivo_reprovacao, dia_cobranca)
      VALUES ($1, $2, 'ativo', $3, true, $4, $5, $6)
      RETURNING *
    `, [user.id, car_id || null, tokenExterno, data_inicio || new Date(), observacoes || null, dia_cobranca || 'segunda']);

    // Se atribuiu carro, marca como indisponível
    if (car_id) {
      await client.query('UPDATE cars SET disponivel = false, updated_at = NOW() WHERE id = $1', [car_id]);
    }

    await client.query('COMMIT');
    res.status(201).json({
      user,
      profile: profileResult.rows[0],
      token: tokenExterno,
      message: `Motorista criado! Token de acesso: ${tokenExterno}`
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao criar motorista:', err);
    res.status(500).json({ error: err.message || 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * GET /api/drivers - Admin: lista todos os motoristas
 */
router.get('/', auth, adminOnly, async (req, res) => {
  try {
    const { status, incluir, somente } = req.query;
    // Filtro de soft-delete:
    //  default: só ATIVOS (deleted_at IS NULL)
    //  ?incluir=antigos: ativos + arquivados (admin pode ver tudo junto)
    //  ?somente=antigos: SÓ arquivados (aba "Motoristas Antigos")
    let where = '';
    if (somente === 'antigos') {
      where = 'WHERE dp.deleted_at IS NOT NULL';
    } else if (incluir === 'antigos') {
      where = ''; // sem filtro deleted_at
    } else {
      where = 'WHERE dp.deleted_at IS NULL';
    }

    let query = `
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        c.marca as car_marca, c.modelo as car_modelo, c.placa as car_placa,
        ci.marca as interesse_marca, ci.modelo as interesse_modelo, ci.ano as interesse_ano, ci.cor as interesse_cor, ci.placa as interesse_placa
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      LEFT JOIN cars ci ON ci.id = dp.car_interesse_id
      ${where}
    `;
    const params = [];

    if (status) {
      query += where ? ' AND dp.status = $1' : ' WHERE dp.status = $1';
      params.push(status);
    }

    query += ' ORDER BY dp.created_at DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Erro ao listar motoristas:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/update - Admin: editar dados do motorista
 */
router.patch('/:id/update', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driverId = req.params.id;
    const { nome, cpf, telefone, email, car_id, dia_cobranca, observacoes, rg, endereco_completo } = req.body;

    // Busca driver
    const driverRes = await client.query('SELECT * FROM driver_profiles WHERE id = $1', [driverId]);
    if (driverRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Motorista não encontrado' }); }
    const driver = driverRes.rows[0];

    // Atualiza user (nome, cpf, telefone, email)
    if (nome || cpf || telefone || email) {
      const fields = [];
      const vals = [];
      let idx = 1;
      if (nome) { fields.push(`nome = $${idx++}`); vals.push(nome); }
      if (cpf) { fields.push(`cpf = $${idx++}`); vals.push(cpf); }
      if (telefone !== undefined) { fields.push(`telefone = $${idx++}`); vals.push(telefone || null); }
      if (email) { fields.push(`email = $${idx++}`); vals.push(email); }
      if (fields.length > 0) {
        vals.push(driver.user_id);
        await client.query(`UPDATE users SET ${fields.join(', ')} WHERE id = $${idx}`, vals);
      }
    }

    // Atualiza perfil (car_id, dia_cobranca, observacoes)
    const profileFields = [];
    const profileVals = [];
    let pIdx = 1;

    if (car_id !== undefined) {
      // Libera carro antigo
      if (driver.car_id && driver.car_id !== parseInt(car_id)) {
        await client.query('UPDATE cars SET disponivel = true, updated_at = NOW() WHERE id = $1', [driver.car_id]);
      }
      // Ocupa novo carro
      if (car_id) {
        await client.query('UPDATE cars SET disponivel = false, updated_at = NOW() WHERE id = $1', [car_id]);
      }
      profileFields.push(`car_id = $${pIdx++}`); profileVals.push(car_id || null);
    }
    if (dia_cobranca !== undefined) { profileFields.push(`dia_cobranca = $${pIdx++}`); profileVals.push(dia_cobranca); }
    if (rg !== undefined) { profileFields.push(`rg = $${pIdx++}`); profileVals.push(rg || null); }
    if (endereco_completo !== undefined) { profileFields.push(`endereco_completo = $${pIdx++}`); profileVals.push(endereco_completo || null); }
    if (observacoes !== undefined) { profileFields.push(`motivo_reprovacao = $${pIdx++}`); profileVals.push(observacoes); }

    if (profileFields.length > 0) {
      profileFields.push(`updated_at = NOW()`);
      profileVals.push(driverId);
      await client.query(`UPDATE driver_profiles SET ${profileFields.join(', ')} WHERE id = $${pIdx}`, profileVals);
    }

    // FIX 2026-12-08 v2: ao trocar o dia de cobrança, move as cobranças semanais em
    // aberto e SEM nenhum pagamento para o dia novo MAIS PRÓXIMO (-3 a +3 dias), para
    // que trocar o dia várias vezes não empurre a cobrança semana a semana.
    // Cobrança já vencida (<= hoje) nunca vai para o futuro: fica e gera aviso.
    // Cobranças com pagamento parcial não são movidas.
    let cobrancasMovidas = [];
    let cobrancasNaoMovidas = [];
    const diasIdx = { 'domingo': 0, 'segunda': 1, 'terca': 2, 'quarta': 3, 'quinta': 4, 'sexta': 5, 'sabado': 6 };
    if (dia_cobranca !== undefined && dia_cobranca !== driver.dia_cobranca && diasIdx[dia_cobranca] !== undefined) {
      const novoDia = diasIdx[dia_cobranca];
      const abertas = await client.query(`
        SELECT id, to_char(semana_ref, 'YYYY-MM-DD') AS ref,
               COALESCE(valor_pago_total, 0) AS pago_total, COALESCE(abatimentos, 0) AS abat
          FROM weekly_charges
         WHERE driver_id = $1 AND pago = false AND COALESCE(tipo, 'semanal') = 'semanal'
         ORDER BY semana_ref DESC
      `, [driverId]);
      for (const ch of abertas.rows) {
        const temPagamento = parseFloat(ch.pago_total) > 0.009 || parseFloat(ch.abat) > 0.009;
        const entries = await client.query(
          'SELECT 1 FROM payment_entries WHERE charge_id = $1 LIMIT 1', [ch.id]
        );
        if (temPagamento || entries.rows.length > 0) { cobrancasNaoMovidas.push({ id: ch.id, semana_ref: ch.ref, motivo: 'tem pagamento' }); continue; }
        const d = new Date(ch.ref + 'T12:00:00Z');
        let delta = (novoDia - d.getUTCDay() + 7) % 7;
        if (delta > 3) delta -= 7; // dia mais próximo: -3..+3
        if (delta === 0) continue;
        d.setUTCDate(d.getUTCDate() + delta);
        const novaRef = d.toISOString().split('T')[0];
        // Pendência vencida NUNCA é movida pela troca de dia (não pode sumir do saldo devedor)
        const hojeStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
        if (ch.ref <= hojeStr) {
          cobrancasNaoMovidas.push({ id: ch.id, semana_ref: ch.ref, motivo: 'já vencida, continua pendente' });
          continue;
        }
        if (novaRef <= hojeStr) {
          cobrancasNaoMovidas.push({ id: ch.id, semana_ref: ch.ref, motivo: 'nova data já passou' });
          continue;
        }
        const conflito = await client.query(
          'SELECT id FROM weekly_charges WHERE driver_id = $1 AND semana_ref = $2 AND id <> $3', [driverId, novaRef, ch.id]
        );
        if (conflito.rows.length > 0) { cobrancasNaoMovidas.push({ id: ch.id, semana_ref: ch.ref, motivo: `já existe cobrança em ${novaRef}` }); continue; }
        await client.query('UPDATE weekly_charges SET semana_ref = $1, updated_at = NOW() WHERE id = $2', [novaRef, ch.id]);
        cobrancasMovidas.push({ id: ch.id, de: ch.ref, para: novaRef });
      }
      if (cobrancasMovidas.length > 0) {
        // SAVEPOINT: se o audit_log falhar, não pode abortar a transação inteira
        await client.query('SAVEPOINT audit_mov');
        try {
          await client.query(
            `INSERT INTO audit_log (user_id, user_email, acao, recurso, recurso_id, ip, via)
             VALUES ($1, $2, 'cobrancas_movidas_dia_cobranca', 'driver_profiles', $3, $4, 'api')`,
            [req.user.id, req.user.email || null, String(driverId), req.ip || null]
          );
          await client.query('RELEASE SAVEPOINT audit_mov');
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT audit_mov');
          console.warn('audit_log cobrancas_movidas:', e.message);
        }
      }
    }

    // Atualiza token_externo se CPF mudou
    if (cpf) {
      const cpfClean = cpf.replace(/\D/g, '');
      const token = cpfClean.substring(0, 6);
      await client.query('UPDATE driver_profiles SET token_externo = $1 WHERE id = $2', [token, driverId]);
    }

    await client.query('COMMIT');
    
    // Retorna driver atualizado
    const updated = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        c.marca as car_marca, c.modelo as car_modelo, c.placa as car_placa,
        c.valor_semanal as car_valor_semanal
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      WHERE dp.id = $1
    `, [driverId]);

    res.json({ ...updated.rows[0], cobrancas_movidas: cobrancasMovidas, cobrancas_nao_movidas: cobrancasNaoMovidas });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao atualizar motorista:', err);
    res.status(500).json({ error: err.message || 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/:id/documents - Admin: upload documento para motorista
 */
router.post('/:id/documents',
  auth, adminOnly,
  setUploadDir('documents'),
  upload.single('arquivo'),
  async (req, res) => {
    try {
      const driverId = req.params.id;
      const tipo = req.query.tipo || req.body.tipo;

      if (!tipo) {
        return res.status(400).json({ error: 'Tipo do documento é obrigatório (?tipo=cnh|comprovante|selfie|perfil_app|contrato|nota_fiscal|outro)' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Nenhum arquivo enviado' });
      }

      // Busca user_id do motorista
      const profile = await pool.query('SELECT user_id FROM driver_profiles WHERE id = $1', [driverId]);
      if (profile.rows.length === 0) return res.status(404).json({ error: 'Motorista não encontrado' });

      const userId = profile.rows[0].user_id;
      const caminho = await processUpload(req.file, 'documents') || `/uploads/documents/${req.file.filename}`;

      // Salva documento
      const result = await pool.query(`
        INSERT INTO documents (user_id, tipo, nome_arquivo, caminho, mime_type, tamanho)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `, [userId, tipo, req.file.originalname, caminho, req.file.mimetype, req.file.size]);

      // Atualiza URL no perfil
      const fieldMap = { cnh: 'cnh_url', comprovante: 'comprovante_url', selfie: 'selfie_url', perfil_app: 'perfil_app_url', contrato: 'contrato_url' };
      if (fieldMap[tipo]) {
        await pool.query(`UPDATE driver_profiles SET ${fieldMap[tipo]} = $1, updated_at = NOW() WHERE id = $2`, [caminho, driverId]);
      }

      res.status(201).json(result.rows[0]);
    } catch (err) {
      console.error('Erro no upload admin:', err);
      res.status(500).json({ error: 'Erro interno' });
    }
  }
);

/**
 * GET /api/drivers/:id - Admin: detalhe motorista
 */
router.get('/:id', auth, adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        c.marca as car_marca, c.modelo as car_modelo, c.placa as car_placa,
        c.valor_semanal as car_valor_semanal, c.valor_caucao as car_valor_caucao,
        ci.marca as interesse_marca, ci.modelo as interesse_modelo, ci.id as interesse_car_id, ci.ano as interesse_ano, ci.cor as interesse_cor, ci.placa as interesse_placa
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      LEFT JOIN cars ci ON ci.id = dp.car_interesse_id
      WHERE dp.id = $1
    `, [req.params.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Motorista não encontrado' });
    }

    // Documentos
    const docs = await pool.query(
      'SELECT * FROM documents WHERE user_id = $1 ORDER BY created_at DESC',
      [result.rows[0].user_id]
    );

    // Cobranças
    const charges = await pool.query(`
      SELECT wc.*,
        COALESCE((SELECT json_agg(a.*) FROM abatimentos a WHERE a.charge_id = wc.id), '[]') as abatimentos_lista,
        COALESCE((SELECT json_agg(ac.*) FROM acrescimos ac WHERE ac.charge_id = wc.id), '[]') as acrescimos_lista,
        GREATEST(
          COALESCE(wc.valor_pago_total, 0),
          COALESCE((SELECT SUM(pe.valor_pago) FROM payment_entries pe WHERE pe.charge_id = wc.id), 0),
          COALESCE((SELECT SUM(p.valor) FROM payments p WHERE p.charge_id = wc.id AND p.status = 'pago'), 0)
        ) as total_pago,
        COALESCE((SELECT json_agg(pe.* ORDER BY pe.data_pagamento) FROM payment_entries pe WHERE pe.charge_id = wc.id), '[]') as pagamentos_manuais,
        COALESCE((SELECT json_agg(json_build_object('id', p.id, 'metodo', p.metodo, 'valor', p.valor, 'status', p.status, 'data_pagamento', p.data_pagamento, 'created_at', p.created_at, 'parcelas', p.parcelas) ORDER BY p.created_at) FROM payments p WHERE p.charge_id = wc.id), '[]') as pagamentos_mp
      FROM weekly_charges wc WHERE wc.driver_id = $1
      ORDER BY wc.semana_ref DESC LIMIT 50
    `, [req.params.id]);

    // Pagamentos
    const payments = await pool.query(
      'SELECT * FROM payments WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 20',
      [req.params.id]
    );

    // Car swap history
    const swaps = await pool.query(`
      SELECT cs.*, ca.marca || ' ' || ca.modelo as carro_anterior, cn.marca || ' ' || cn.modelo as carro_novo
      FROM car_swaps cs LEFT JOIN cars ca ON ca.id = cs.car_anterior_id LEFT JOIN cars cn ON cn.id = cs.car_novo_id
      WHERE cs.driver_id = $1 ORDER BY cs.created_at DESC
    `, [req.params.id]);

    const driver = result.rows[0];
    driver.documents = docs.rows;
    driver.charges = charges.rows;
    driver.payments = payments.rows;
    driver.car_swaps = swaps.rows;

    res.json(driver);
  } catch (err) {
    console.error('Erro ao buscar motorista:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/approve - Admin: aprovar motorista
 */
router.patch('/:id/approve', auth, adminOnly, async (req, res) => {
  try {
    const { car_id } = req.body;

    const result = await pool.query(`
      UPDATE driver_profiles
      SET status = 'aprovado', car_id = $1, updated_at = NOW()
      WHERE id = $2 AND status = 'em_analise'
      RETURNING *
    `, [car_id || null, req.params.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Motorista não encontrado ou status inválido' });
    }

    // Se associou carro, marca como indisponível
    if (car_id) {
      await pool.query('UPDATE cars SET disponivel = false, updated_at = NOW() WHERE id = $1', [car_id]);
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao aprovar:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/reject - Admin: reprovar motorista
 */
router.patch('/:id/reject', auth, adminOnly, async (req, res) => {
  try {
    const { motivo } = req.body;

    const result = await pool.query(`
      UPDATE driver_profiles
      SET status = 'reprovado', motivo_reprovacao = $1, updated_at = NOW()
      WHERE id = $2 AND status = 'em_analise'
      RETURNING *
    `, [motivo || null, req.params.id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Motorista não encontrado ou status inválido' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao reprovar:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/activate - Admin: ativar motorista (após caução + contrato)
 */
router.patch('/:id/activate', auth, adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      UPDATE driver_profiles
      SET status = 'ativo', data_inicio = NOW(), updated_at = NOW()
      WHERE id = $1 AND status = 'aprovado' AND (caucao_pago = true OR caucao_liberada = true)
      RETURNING *
    `, [req.params.id]);

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Motorista precisa estar aprovado e com caução paga (ou liberada) para ativar' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao ativar:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/confirm-contract - Admin: confirmar contrato Gov.br
 */
router.patch('/:id/confirm-contract', auth, adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      UPDATE driver_profiles
      SET contrato_confirmado = true, updated_at = NOW()
      WHERE id = $1 AND contrato_url IS NOT NULL
      RETURNING *
    `, [req.params.id]);

    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Contrato não enviado pelo motorista' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao confirmar contrato:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/confirm-caucao - Admin: confirmar caução manualmente
 */
router.patch('/:id/confirm-caucao', auth, adminOnly, async (req, res) => {
  try {
    const driverId = req.params.id;

    const check = await pool.query('SELECT id, caucao_pago FROM driver_profiles WHERE id = $1', [driverId]);
    if (check.rows.length === 0) return res.status(404).json({ error: 'Motorista não encontrado' });
    if (check.rows[0].caucao_pago) return res.status(400).json({ error: 'Caução já foi confirmada' });

    const PaymentService = require('../services/PaymentService');
    await PaymentService.confirmarCaucao(driverId);

    const result = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
             c.marca AS car_marca, c.modelo AS car_modelo, c.placa AS car_placa,
             c.valor_semanal AS car_valor_semanal, c.valor_caucao AS car_valor_caucao
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      WHERE dp.id = $1
    `, [driverId]);

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao confirmar caução manualmente:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/liberar-caucao - Admin: liberar motorista sem caução paga
 */
router.patch('/:id/liberar-caucao', auth, adminOnly, async (req, res) => {
  try {
    const driverId = req.params.id;
    const liberar = req.body.liberar !== false; // true para liberar, false para revogar

    const result = await pool.query(`
      UPDATE driver_profiles
      SET caucao_liberada = $2, updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `, [driverId, liberar]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Motorista não encontrado' });
    }

    // Ao liberar: cria charge tipo 'caucao' pendente, se ainda não existir
    if (liberar) {
      const carRes = await pool.query(`
        SELECT c.valor_caucao FROM driver_profiles dp
        LEFT JOIN cars c ON c.id = dp.car_id
        WHERE dp.id = $1
      `, [driverId]);
      const valorCaucao = parseFloat(carRes.rows[0]?.valor_caucao || 0);

      if (valorCaucao > 0) {
        const existing = await pool.query(
          "SELECT id FROM weekly_charges WHERE driver_id = $1 AND tipo = 'caucao'",
          [driverId]
        );
        if (existing.rows.length === 0) {
          await pool.query(`
            INSERT INTO weekly_charges
              (driver_id, semana_ref, valor_base, valor_final, tipo, titulo, observacoes)
            VALUES ($1, CURRENT_DATE, $2, $2, 'caucao', 'Caução', 'Caução liberada sem pagamento — cobrança retroativa')
          `, [driverId, valorCaucao]);
        }
      }
    }

    const full = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
             c.marca AS car_marca, c.modelo AS car_modelo, c.placa AS car_placa,
             c.valor_semanal AS car_valor_semanal, c.valor_caucao AS car_valor_caucao
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      WHERE dp.id = $1
    `, [driverId]);

    res.json(full.rows[0]);
  } catch (err) {
    console.error('Erro ao liberar caução:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * POST /api/drivers/:id/charges - Admin: criar cobrança semanal
 */
router.post('/:id/charges', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { semana_ref, valor_base, observacoes, titulo } = req.body;
    const driverId = req.params.id;

    if (!semana_ref || !valor_base) {
      return res.status(400).json({ error: 'semana_ref e valor_base são obrigatórios' });
    }

    // FIX 2026-07-09: calcula crédito real (sobrepagamento em pagas menos já aplicado)
    const creditoTotalQ = await client.query(
      `SELECT COALESCE(SUM(valor_pago_total - valor_final), 0) AS total
         FROM weekly_charges
        WHERE driver_id = $1 AND pago = true
          AND valor_pago_total > valor_final + 0.01`,
      [driverId]
    );
    const jaAplicadoQ = await client.query(
      `SELECT COALESCE(SUM(-credito_anterior), 0) AS ja_aplicado
         FROM weekly_charges
        WHERE driver_id = $1 AND credito_anterior < 0`,
      [driverId]
    );
    const creditoDisponivel =
      parseFloat(creditoTotalQ.rows[0].total) -
      parseFloat(jaAplicadoQ.rows[0].ja_aplicado);
    const creditoAnterior = creditoDisponivel > 0.01 ? -creditoDisponivel : 0;

    // Busca settings de multa
    const settingsResult = await client.query(
      "SELECT chave, valor FROM settings WHERE chave IN ('multa_tipo', 'multa_valor', 'multa_carencia_dias', 'multa_diferida')"
    );
    const settings = {};
    settingsResult.rows.forEach(r => { settings[r.chave] = r.valor; });

    // Calcula valor final
    const base = parseFloat(valor_base);
    const valorFinal = base + creditoAnterior; // crédito é negativo, então subtrai

    const result = await client.query(`
      INSERT INTO weekly_charges (driver_id, semana_ref, valor_base, credito_anterior, valor_final, observacoes, titulo)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *
    `, [driverId, semana_ref, base, creditoAnterior, Math.max(valorFinal, 0), observacoes || null, titulo || null]);

    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao criar cobrança:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/charges/auto-generate - Admin: gerar cobranças automáticas
 * Gera cobrança para todos motoristas ativos cujo dia_cobranca = dia informado
 * Se não informar dia, usa o dia atual da semana
 */
router.post('/charges/auto-generate', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const diasMap = { 0: 'domingo', 1: 'segunda', 2: 'terca', 3: 'quarta', 4: 'quinta', 5: 'sexta', 6: 'sabado' };
    const diaFiltro = req.body.dia_cobranca || diasMap[new Date().getDay()];
    const semanaRef = req.body.semana_ref || new Date().toISOString().split('T')[0];

    // Busca motoristas ativos com carro atribuído nesse dia
    const drivers = await client.query(`
      SELECT dp.id, dp.car_id, dp.dia_cobranca, c.valor_semanal
      FROM driver_profiles dp
      JOIN cars c ON c.id = dp.car_id
      WHERE dp.status = 'ativo'
        AND dp.car_id IS NOT NULL
        AND dp.dia_cobranca = $1
    `, [diaFiltro]);

    let geradas = 0;
    let puladas = 0;
    const detalhes = [];

    for (const drv of drivers.rows) {
      // Verifica se já existe cobrança nessa semana
      const exists = await client.query(
        'SELECT id FROM weekly_charges WHERE driver_id = $1 AND semana_ref = $2',
        [drv.id, semanaRef]
      );
      if (exists.rows.length > 0) {
        puladas++;
        continue;
      }

      // FIX 2026-07-09: calcula crédito real disponível.
      // Antes: copiava credito_anterior da última — propagava crédito pra sempre sem consumir.
      // Agora: soma sobrepagamento em cobranças pagas MENOS o que já foi aplicado em
      // cobranças anteriores (via credito_anterior negativo).
      const creditoTotalQ = await client.query(
        `SELECT COALESCE(SUM(valor_pago_total - valor_final), 0) AS total
           FROM weekly_charges
          WHERE driver_id = $1 AND pago = true
            AND valor_pago_total > valor_final + 0.01`,
        [drv.id]
      );
      const jaAplicadoQ = await client.query(
        `SELECT COALESCE(SUM(-credito_anterior), 0) AS ja_aplicado
           FROM weekly_charges
          WHERE driver_id = $1 AND credito_anterior < 0`,
        [drv.id]
      );
      const creditoDisponivel =
        parseFloat(creditoTotalQ.rows[0].total) -
        parseFloat(jaAplicadoQ.rows[0].ja_aplicado);
      const creditoAnterior = creditoDisponivel > 0.01 ? -creditoDisponivel : 0;

      const base = parseFloat(drv.valor_semanal);
      const valorFinal = Math.max(base + creditoAnterior, 0);

      await client.query(`
        INSERT INTO weekly_charges (driver_id, semana_ref, valor_base, credito_anterior, valor_final, observacoes)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [drv.id, semanaRef, base, creditoAnterior, valorFinal, 'Gerada automaticamente']);

      geradas++;
      detalhes.push({ driver_id: drv.id, valor: valorFinal });
    }

    await client.query('COMMIT');
    res.json({
      dia: diaFiltro,
      semana_ref: semanaRef,
      total_motoristas: drivers.rows.length,
      geradas,
      puladas,
      detalhes
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao gerar cobranças:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/:driverId/charges/:chargeId/manutencao
 * Admin lança manutenção diretamente (cria abatimento JÁ aprovado, sem esperar submit
 * do motorista). Reaproveita a lógica de propagar crédito, marcar cobrança paga, etc.
 */
router.post('/:driverId/charges/:chargeId/manutencao',
  auth, adminOnly,
  setUploadDir('notas'),
  upload.single('nota'),
  async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { driverId, chargeId } = req.params;
      const { descricao, valor } = req.body;
      const valorAbate = parseFloat(valor);
      if (!valor || isNaN(valorAbate) || valorAbate <= 0) {
        return res.status(400).json({ error: 'Valor é obrigatório e deve ser positivo' });
      }

      const chargeQ = await client.query(
        `SELECT id, valor_base, valor_final, valor_pago_total, pago,
                credito_anterior, abatimentos AS abat_atual, multa
           FROM weekly_charges
          WHERE id = $1 AND driver_id = $2`,
        [chargeId, driverId]
      );
      if (chargeQ.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Cobrança não encontrada' });
      }
      const c = chargeQ.rows[0];

      // FIX 2026-07-09: respeita multa_diferida
      const multaDifQ = await client.query(
        `SELECT valor FROM settings WHERE chave = 'multa_diferida'`
      );
      const multaDiferida = multaDifQ.rows[0]?.valor === 'true';
      const multaEfetiva = multaDiferida ? 0 : parseFloat(c.multa);

      const notaUrl = req.file
        ? (await processUpload(req.file, 'notas') || `/uploads/notas/${req.file.filename}`)
        : null;

      // Insere abatimento JÁ aprovado
      await client.query(
        `INSERT INTO abatimentos (charge_id, driver_id, descricao, valor, nota_url, aprovado)
         VALUES ($1, $2, $3, $4, $5, true)`,
        [chargeId, driverId, descricao || null, valorAbate, notaUrl]
      );

      // Recalcula abatimentos totais + valor_final da cobrança
      const totalAbatQ = await client.query(
        'SELECT COALESCE(SUM(valor), 0) as total FROM abatimentos WHERE charge_id = $1 AND aprovado = true',
        [chargeId]
      );
      const totalAbat = parseFloat(totalAbatQ.rows[0].total);
      await client.query(
        'UPDATE weekly_charges SET abatimentos = $1, updated_at = NOW() WHERE id = $2',
        [totalAbat, chargeId]
      );

      // Registra na manutenção do veículo
      const driverCar = await client.query(
        'SELECT dp.car_id, u.nome FROM driver_profiles dp JOIN users u ON u.id = dp.user_id WHERE dp.id = $1',
        [driverId]
      );
      if (driverCar.rows.length > 0 && driverCar.rows[0].car_id) {
        await client.query(
          `INSERT INTO car_maintenance (car_id, tipo, descricao, data_realizacao, valor, observacoes)
           VALUES ($1, $2, $3, NOW(), $4, $5)`,
          [
            driverCar.rows[0].car_id,
            descricao || 'Manutenção (lançada pelo admin)',
            descricao || null,
            valorAbate,
            `Lançada diretamente pelo admin — ${driverCar.rows[0].nome}`,
          ]
        );
      }

      await client.query('COMMIT');
      // Service reconcilia: recalcula valor_final, marca cobranças pagas,
      // propaga sobrepagamento como payment_entry na próxima semana
      const resumo = await runReconciliacao(pool, { driverId, apply: true });
      res.status(201).json({
        message: 'Manutenção lançada',
        reconciliacao: resumo,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Erro ao lançar manutenção:', err);
      res.status(500).json({ error: err.message || 'Erro interno' });
    } finally {
      client.release();
    }
  }
);

/**
 * PATCH /api/drivers/:driverId/abatimentos/:id/approve - Admin: aprovar abatimento
 */
router.patch('/:driverId/abatimentos/:id/approve', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const abat = await client.query(
      'SELECT * FROM abatimentos WHERE id = $1 AND driver_id = $2',
      [req.params.id, req.params.driverId]
    );

    if (abat.rows.length === 0) {
      return res.status(404).json({ error: 'Abatimento não encontrado' });
    }

    const abatimento = abat.rows[0];

    // Marca como aprovado
    await client.query(
      'UPDATE abatimentos SET aprovado = true WHERE id = $1',
      [abatimento.id]
    );

    // Atualiza total de abatimentos na cobrança
    const totalAbat = await client.query(
      'SELECT COALESCE(SUM(valor), 0) as total FROM abatimentos WHERE charge_id = $1 AND aprovado = true',
      [abatimento.charge_id]
    );

    const total = parseFloat(totalAbat.rows[0].total);

    // Grava total de abatimentos (o service reconcilia o valor_final)
    await client.query(
      'UPDATE weekly_charges SET abatimentos = $1, updated_at = NOW() WHERE id = $2',
      [total, abatimento.charge_id]
    );

    // Registra automaticamente na manutenção do veículo
    const driverCar = await client.query(
      'SELECT dp.car_id, u.nome FROM driver_profiles dp JOIN users u ON u.id = dp.user_id WHERE dp.id = $1',
      [req.params.driverId]
    );
    if (driverCar.rows.length > 0 && driverCar.rows[0].car_id) {
      await client.query(`
        INSERT INTO car_maintenance (car_id, tipo, descricao, data_realizacao, valor, observacoes, abatimento_id)
        VALUES ($1, $2, $3, NOW(), $4, $5, $6)
      `, [
        driverCar.rows[0].car_id,
        abatimento.descricao || 'Manutenção (abatimento)',
        abatimento.descricao || null,
        parseFloat(abatimento.valor),
        `Custeado pelo motorista ${driverCar.rows[0].nome} — abatido da cobrança semanal`,
        abatimento.id,
      ]);
    }

    await client.query('COMMIT');
    // Reconcilia o motorista: recalcula valor_final, marca cobranças pagas
    // quando pagamento cobrir, propaga sobrepagamento como payment_entry
    const resumo = await runReconciliacao(pool, { driverId: abatimento.driver_id, apply: true });
    res.json({
      message: 'Abatimento aprovado',
      abatimento: { ...abatimento, aprovado: true },
      reconciliacao: resumo,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao aprovar abatimento:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/drivers/:driverId/abatimentos/:id
 * Admin: apagar abatimento (pendente OU aprovado). Se estava aprovado, reverte:
 *  - subtrai valor de weekly_charges.abatimentos
 *  - recalcula valor_final
 *  - se cobrança foi automaticamente marcada paga por esse abatimento e agora
 *    valor_pago_total < valor_final, desmarca pago
 *  - se havia crédito propagado em cobrança futura, desconta de volta
 *  - remove car_maintenance vinculado (abatimento_id = X)
 */
router.delete('/:driverId/abatimentos/:id', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const abatQ = await client.query(
      'SELECT * FROM abatimentos WHERE id = $1 AND driver_id = $2',
      [req.params.id, req.params.driverId]
    );
    if (abatQ.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Abatimento não encontrado' });
    }
    const abat = abatQ.rows[0];
    const eraAprovado = abat.aprovado;

    // Remove car_maintenance vinculado (se registrado por essa aprovação)
    await client.query(
      'DELETE FROM car_maintenance WHERE abatimento_id = $1',
      [abat.id]
    );

    // Remove o abatimento
    await client.query('DELETE FROM abatimentos WHERE id = $1', [abat.id]);

    let creditoRevertido = 0;
    let semanaRestaurada = null;

    if (eraAprovado && abat.charge_id) {
      // Recalcula total de abatimentos aprovados na cobrança
      const totalQ = await client.query(
        'SELECT COALESCE(SUM(valor), 0) as total FROM abatimentos WHERE charge_id = $1 AND aprovado = true',
        [abat.charge_id]
      );
      const total = parseFloat(totalQ.rows[0].total);

      const chargeQ = await client.query(
        `SELECT valor_base, credito_anterior, multa, valor_pago_total, pago
           FROM weekly_charges WHERE id = $1`,
        [abat.charge_id]
      );
      if (chargeQ.rows.length > 0) {
        const c = chargeQ.rows[0];
        const novoFinal = Math.max(
          parseFloat(c.valor_base) - total +
            parseFloat(c.credito_anterior) + parseFloat(c.multa),
          0
        );
        const vPago = parseFloat(c.valor_pago_total || 0);
        // Se estava paga mas agora falta dinheiro (pagamento < novo valor_final), reabre
        const deveReabrir = c.pago && vPago < novoFinal - 0.01;
        await client.query(
          `UPDATE weekly_charges
              SET abatimentos = $1, valor_final = $2,
                  pago = CASE WHEN $3 THEN false ELSE pago END,
                  saldo_devedor = GREATEST($2 - COALESCE(valor_pago_total, 0), 0),
                  data_pagamento = CASE WHEN $3 THEN NULL ELSE data_pagamento END,
                  updated_at = NOW()
            WHERE id = $4`,
          [total, novoFinal, deveReabrir, abat.charge_id]
        );

        // Desfaz crédito propagado: se este abatimento gerou sobrepagamento antes,
        // agora vamos calcular o excedente REMANESCENTE e ajustar próxima cobrança
        const excedenteRemanescente = Math.max(vPago - novoFinal, 0);
        // Calcula quanto crédito ainda deveria estar aplicado na próxima cobrança
        const totalCreditoDisponivelQ = await client.query(
          `SELECT COALESCE(SUM(valor_pago_total - valor_final), 0) AS total
             FROM weekly_charges
            WHERE driver_id = $1 AND pago = true
              AND valor_pago_total > valor_final + 0.01`,
          [abat.driver_id]
        );
        const totalCreditoDisponivel = parseFloat(totalCreditoDisponivelQ.rows[0].total);
        const jaAplicadoQ = await client.query(
          `SELECT id, valor_base, credito_anterior, abatimentos, multa
             FROM weekly_charges
            WHERE driver_id = $1 AND credito_anterior < 0
            ORDER BY semana_ref ASC`,
          [abat.driver_id]
        );
        let creditoAlvo = totalCreditoDisponivel;
        for (const row of jaAplicadoQ.rows) {
          const aplicadoAtual = -parseFloat(row.credito_anterior);
          const novoAplicado = Math.min(aplicadoAtual, creditoAlvo);
          if (novoAplicado !== aplicadoAtual) {
            const novoCredAnt = -novoAplicado;
            const novoFinalRow = Math.max(
              parseFloat(row.valor_base) - parseFloat(row.abatimentos) +
                novoCredAnt + parseFloat(row.multa),
              0
            );
            await client.query(
              `UPDATE weekly_charges
                  SET credito_anterior = $1, valor_final = $2, updated_at = NOW()
                WHERE id = $3`,
              [novoCredAnt, novoFinalRow, row.id]
            );
            creditoRevertido += aplicadoAtual - novoAplicado;
            semanaRestaurada = row.id;
          }
          creditoAlvo -= novoAplicado;
        }
      }
    }

    await client.query('COMMIT');
    res.json({
      message: 'Abatimento removido',
      era_aprovado: eraAprovado,
      credito_revertido: creditoRevertido,
      semana_restaurada: semanaRestaurada,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao apagar abatimento:', err);
    res.status(500).json({ error: err.message || 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/:id/acrescimos - Admin: adicionar acréscimo a uma cobrança
 */
router.post('/:id/acrescimos', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { charge_id, descricao, valor } = req.body;
    const driverId = req.params.id;

    if (!charge_id || !descricao || !valor) {
      return res.status(400).json({ error: 'charge_id, descricao e valor são obrigatórios' });
    }

    // Verifica se a cobrança existe e pertence ao motorista
    const charge = await client.query(
      'SELECT * FROM weekly_charges WHERE id = $1 AND driver_id = $2',
      [charge_id, driverId]
    );
    if (charge.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cobrança não encontrada' });
    }

    // Insere acréscimo
    const result = await client.query(`
      INSERT INTO acrescimos (charge_id, driver_id, descricao, valor)
      VALUES ($1, $2, $3, $4) RETURNING *
    `, [charge_id, driverId, descricao, parseFloat(valor)]);

    // Recalcula valor_final
    const totalAcrescimos = await client.query(
      'SELECT COALESCE(SUM(valor), 0) as total FROM acrescimos WHERE charge_id = $1',
      [charge_id]
    );
    const totalAbatimentos = await client.query(
      'SELECT COALESCE(SUM(valor), 0) as total FROM abatimentos WHERE charge_id = $1 AND aprovado = true',
      [charge_id]
    );

    const c = charge.rows[0];
    const valorFinal = parseFloat(c.valor_base) - parseFloat(totalAbatimentos.rows[0].total) 
      + parseFloat(c.credito_anterior) + parseFloat(c.multa) + parseFloat(totalAcrescimos.rows[0].total);

    await client.query(
      'UPDATE weekly_charges SET valor_final = $1, updated_at = NOW() WHERE id = $2',
      [Math.max(valorFinal, 0), charge_id]
    );

    await client.query('COMMIT');
    res.status(201).json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao adicionar acréscimo:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/drivers/:id/acrescimos/:acrescimoId - Admin: remover acréscimo
 */
router.delete('/:id/acrescimos/:acrescimoId', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const acr = await client.query(
      'SELECT * FROM acrescimos WHERE id = $1 AND driver_id = $2',
      [req.params.acrescimoId, req.params.id]
    );
    if (acr.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Acréscimo não encontrado' });
    }

    const chargeId = acr.rows[0].charge_id;
    await client.query('DELETE FROM acrescimos WHERE id = $1', [req.params.acrescimoId]);

    // Recalcula
    const totalAcrescimos = await client.query(
      'SELECT COALESCE(SUM(valor), 0) as total FROM acrescimos WHERE charge_id = $1', [chargeId]
    );
    const totalAbatimentos = await client.query(
      'SELECT COALESCE(SUM(valor), 0) as total FROM abatimentos WHERE charge_id = $1 AND aprovado = true', [chargeId]
    );
    const charge = await client.query('SELECT * FROM weekly_charges WHERE id = $1', [chargeId]);

    if (charge.rows.length > 0) {
      const c = charge.rows[0];
      const valorFinal = parseFloat(c.valor_base) - parseFloat(totalAbatimentos.rows[0].total)
        + parseFloat(c.credito_anterior) + parseFloat(c.multa) + parseFloat(totalAcrescimos.rows[0].total);
      await client.query('UPDATE weekly_charges SET valor_final = $1, updated_at = NOW() WHERE id = $2',
        [Math.max(valorFinal, 0), chargeId]);
    }

    await client.query('COMMIT');
    res.json({ message: 'Acréscimo removido' });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

// ========================================================
//  ACERTO FINAL / RESCISÃO (Etapa 3)
// ========================================================

/**
 * POST /api/drivers/:id/settlement - Admin: gerar acerto final e rescindir
 */
router.post('/:id/settlement', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driverId = req.params.id;
    const { debitos_pendentes, multas_acumuladas, danos, outros_descontos, observacoes } = req.body;

    // Busca dados do motorista
    const driverRes = await client.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        c.marca as car_marca, c.modelo as car_modelo, c.placa as car_placa,
        c.valor_caucao as car_valor_caucao, c.id as car_id_ref
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      WHERE dp.id = $1
    `, [driverId]);

    if (driverRes.rows.length === 0) {
      return res.status(404).json({ error: 'Motorista não encontrado' });
    }

    const driver = driverRes.rows[0];

    // Idempotencia: impede acerto duplo
    const existingSettlement = await client.query('SELECT id FROM final_settlements WHERE driver_id = $1', [driverId]);
    if (existingSettlement.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Acerto final já realizado para este motorista' });
    }

    const valorCaucao = parseFloat(driver.car_valor_caucao || 0);
    const debitos = parseFloat(debitos_pendentes || 0);
    const multas = parseFloat(multas_acumuladas || 0);
    const danosVal = parseFloat(danos || 0);
    const outros = parseFloat(outros_descontos || 0);
    const saldoFinal = valorCaucao - debitos - multas - danosVal - outros;

    // Salva na tabela final_settlements
    const settlement = await client.query(`
      INSERT INTO final_settlements (driver_id, debitos_pendentes, multas_acumuladas, danos, outros_descontos, valor_caucao, saldo_final, observacoes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `, [driverId, debitos, multas, danosVal, outros, valorCaucao, saldoFinal, observacoes || null]);

    // Atualiza status para rescindido
    await client.query(`
      UPDATE driver_profiles SET status = 'rescindido', data_rescisao = NOW(), updated_at = NOW()
      WHERE id = $1
    `, [driverId]);

    // Libera o carro
    if (driver.car_id_ref) {
      await client.query('UPDATE cars SET disponivel = true, updated_at = NOW() WHERE id = $1', [driver.car_id_ref]);
    }

    // Gera relatório HTML
    const fs = require('fs');
    const path = require('path');
    const dataHoje = new Date().toLocaleDateString('pt-BR');
    const fmt = (v) => parseFloat(v).toFixed(2).replace('.', ',');

    const htmlPdf = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<style>
body{font-family:Arial,sans-serif;font-size:14px;color:#333;max-width:700px;margin:0 auto;padding:40px}
h1{color:#1e40af;font-size:22px;border-bottom:2px solid #1e40af;padding-bottom:10px}
h2{color:#374151;font-size:16px;margin-top:30px}
table{width:100%;border-collapse:collapse;margin:15px 0}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #e5e7eb}
th{background:#f3f4f6;font-weight:600;color:#374151}
.total{font-size:18px;font-weight:bold}
.positive{color:#15803d}.negative{color:#dc2626}
.highlight{background:#f0f9ff;padding:15px;border-radius:8px;margin:20px 0}
.footer{margin-top:40px;font-size:12px;color:#9ca3af;border-top:1px solid #e5e7eb;padding-top:15px}
</style>
</head>
<body>
<h1>IMP Locadora — Relatório de Acerto Final</h1>
<h2>Dados do Motorista</h2>
<table>
<tr><th>Nome</th><td>${driver.nome}</td></tr>
<tr><th>CPF</th><td>${driver.cpf || '—'}</td></tr>
<tr><th>Email</th><td>${driver.email}</td></tr>
<tr><th>Telefone</th><td>${driver.telefone || '—'}</td></tr>
<tr><th>Data início</th><td>${driver.data_inicio ? new Date(driver.data_inicio).toLocaleDateString('pt-BR') : '—'}</td></tr>
<tr><th>Data rescisão</th><td>${dataHoje}</td></tr>
</table>
<h2>Dados do Veículo</h2>
<table>
<tr><th>Veículo</th><td>${driver.car_marca || ''} ${driver.car_modelo || ''}</td></tr>
<tr><th>Placa</th><td>${driver.car_placa || '—'}</td></tr>
</table>
<h2>Demonstrativo Financeiro</h2>
<table>
<tr><th>Item</th><th style="text-align:right">Valor (R$)</th></tr>
<tr><td>Valor do Caução</td><td style="text-align:right">${fmt(valorCaucao)}</td></tr>
<tr><td>(−) Débitos semanais pendentes</td><td style="text-align:right;color:#dc2626">−${fmt(debitos)}</td></tr>
<tr><td>(−) Multas acumuladas</td><td style="text-align:right;color:#dc2626">−${fmt(multas)}</td></tr>
<tr><td>(−) Danos ao veículo</td><td style="text-align:right;color:#dc2626">−${fmt(danosVal)}</td></tr>
<tr><td>(−) Outros descontos</td><td style="text-align:right;color:#dc2626">−${fmt(outros)}</td></tr>
</table>
<div class="highlight">
<table><tr>
<td class="total">SALDO FINAL</td>
<td class="total ${saldoFinal >= 0 ? 'positive' : 'negative'}" style="text-align:right">
${saldoFinal >= 0 ? 'R$ ' + fmt(saldoFinal) + ' (devolver ao motorista)' : 'R$ ' + fmt(Math.abs(saldoFinal)) + ' (motorista deve)'}
</td>
</tr></table>
</div>
${observacoes ? '<h2>Observações</h2><p>' + escapeHtml(observacoes).replace(/\n/g, '<br>') + '</p>' : ''}
<div class="footer">
<p>Documento gerado em ${dataHoje} pelo sistema IMP Locadora. ID: #${settlement.rows[0].id}</p>
</div>
</body></html>`;

    const uploadDir = process.env.UPLOAD_DIR || './uploads';
    const settlementDir = path.join(uploadDir, 'settlements');
    if (!fs.existsSync(settlementDir)) fs.mkdirSync(settlementDir, { recursive: true });

    const filename = `acerto_${driverId}_${Date.now()}.html`;
    fs.writeFileSync(path.join(settlementDir, filename), htmlPdf);

    let pdfUrl = `/uploads/settlements/${filename}`;
    const { uploadToCloud: uploadSettlement, isConfigured: isSettlementCloud } = require('../utils/cloudinary');
    if (isSettlementCloud()) {
      const cloudUrl = await uploadSettlement(path.join(settlementDir, filename), 'settlements');
      if (cloudUrl) pdfUrl = cloudUrl;
    }
    await client.query('UPDATE final_settlements SET pdf_url = $1 WHERE id = $2', [pdfUrl, settlement.rows[0].id]);

    await client.query('COMMIT');

    res.json({
      message: 'Acerto final gerado e motorista rescindido',
      settlement: { ...settlement.rows[0], pdf_url: pdfUrl },
      saldo_final: saldoFinal,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro no acerto final:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/drivers/:id - Admin: ARQUIVA motorista (soft-delete).
 * NÃO apaga dados. Marca deleted_at=NOW() em driver_profiles e em todos
 * os registros relacionados. Motorista some das listas default mas
 * aparece em "Motoristas Antigos" (?somente=antigos).
 * Libera o carro pra próximo motorista usar.
 * Restaurável via PATCH /:id/restore.
 */
router.delete('/:id', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driverId = req.params.id;

    // Busca driver (mesmo se já arquivado, pra dar resposta clara)
    const driverRes = await client.query('SELECT * FROM driver_profiles WHERE id = $1', [driverId]);
    if (driverRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Motorista não encontrado' }); }
    const driver = driverRes.rows[0];

    if (driver.deleted_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Motorista já está arquivado em "Motoristas Antigos".' });
    }

    // Libera o carro (motorista arquivado não usa mais)
    if (driver.car_id) {
      await client.query('UPDATE cars SET disponivel = true, updated_at = NOW() WHERE id = $1', [driver.car_id]);
    }

    // SOFT-DELETE: preserva TUDO (fotos, dados de cadastro, histórico de pagamentos).
    // Marca deleted_at em driver_profiles + tabelas relacionadas. user fica preservado
    // pra histórico de auth aparecer no audit_log.
    await client.query('UPDATE driver_profiles SET deleted_at = NOW(), updated_at = NOW(), car_id = NULL WHERE id = $1', [driverId]);
    await client.query('UPDATE users SET deleted_at = NOW(), ativo = false WHERE id = $1', [driver.user_id]);
    await client.query('UPDATE weekly_charges SET deleted_at = NOW() WHERE driver_id = $1 AND deleted_at IS NULL', [driverId]);
    await client.query('UPDATE payments SET deleted_at = NOW() WHERE driver_id = $1 AND deleted_at IS NULL', [driverId]);
    await client.query('UPDATE abatimentos SET deleted_at = NOW() WHERE driver_id = $1 AND deleted_at IS NULL', [driverId]);
    await client.query('UPDATE acrescimos SET deleted_at = NOW() WHERE driver_id = $1 AND deleted_at IS NULL', [driverId]);
    await client.query('UPDATE final_settlements SET deleted_at = NOW() WHERE driver_id = $1 AND deleted_at IS NULL', [driverId]);
    await client.query('UPDATE documents SET deleted_at = NOW() WHERE user_id = $1 AND deleted_at IS NULL', [driver.user_id]);

    // Audit log
    try {
      await client.query(
        `INSERT INTO audit_log (user_id, user_email, acao, recurso, recurso_id, via, ip)
         VALUES ($1, $2, 'soft_delete_driver', 'driver_profiles', $3, $4, $5)`,
        [req.user.id, req.user.email, String(driverId), req.user.via || 'password', req.ip || null]
      );
    } catch (_) { /* audit pode não existir */ }

    await client.query('COMMIT');
    res.json({ message: 'Motorista arquivado em "Motoristas Antigos". Dados preservados — restaure se foi engano.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao arquivar motorista:', err);
    res.status(500).json({ error: err.message || 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * PATCH /api/drivers/:id/restore - Admin: desarquiva motorista (undo do DELETE).
 * Limpa deleted_at de driver_profiles + tabelas relacionadas. user volta ativo.
 * NOTA: não reatribui carro automaticamente (admin escolhe depois).
 */
router.patch('/:id/restore', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const driverId = req.params.id;

    const driverRes = await client.query('SELECT * FROM driver_profiles WHERE id = $1', [driverId]);
    if (driverRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Motorista não encontrado' }); }
    const driver = driverRes.rows[0];
    if (!driver.deleted_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Motorista não está arquivado.' });
    }

    await client.query('UPDATE driver_profiles SET deleted_at = NULL, updated_at = NOW() WHERE id = $1', [driverId]);
    await client.query('UPDATE users SET deleted_at = NULL, ativo = true WHERE id = $1', [driver.user_id]);
    await client.query('UPDATE weekly_charges SET deleted_at = NULL WHERE driver_id = $1', [driverId]);
    await client.query('UPDATE payments SET deleted_at = NULL WHERE driver_id = $1', [driverId]);
    await client.query('UPDATE abatimentos SET deleted_at = NULL WHERE driver_id = $1', [driverId]);
    await client.query('UPDATE acrescimos SET deleted_at = NULL WHERE driver_id = $1', [driverId]);
    await client.query('UPDATE final_settlements SET deleted_at = NULL WHERE driver_id = $1', [driverId]);
    await client.query('UPDATE documents SET deleted_at = NULL WHERE user_id = $1', [driver.user_id]);

    try {
      await client.query(
        `INSERT INTO audit_log (user_id, user_email, acao, recurso, recurso_id, via, ip)
         VALUES ($1, $2, 'restore_driver', 'driver_profiles', $3, $4, $5)`,
        [req.user.id, req.user.email, String(driverId), req.user.via || 'password', req.ip || null]
      );
    } catch (_) { /* audit pode não existir */ }

    await client.query('COMMIT');
    res.json({ message: 'Motorista restaurado. Reatribua um carro se necessário.' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao restaurar motorista:', err);
    res.status(500).json({ error: err.message || 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/:id/generate-contract - Admin: gerar contrato PDF
 */
router.post('/:id/generate-contract', auth, adminOnly, async (req, res) => {
  try {
    const driverId = req.params.id;
    const extraData = req.body;
    console.log('[CONTRATO] Iniciando geração para driver:', driverId);

    // Busca dados do motorista
    const driverRes = await pool.query(`
      SELECT dp.*, u.nome, u.email, u.cpf, u.telefone,
        c.marca as car_marca, c.modelo as car_modelo, c.placa as car_placa,
        c.cor as car_cor, c.ano as car_ano, c.valor_semanal, c.valor_caucao,
        c.renavam as car_renavam
      FROM driver_profiles dp
      JOIN users u ON u.id = dp.user_id
      LEFT JOIN cars c ON c.id = dp.car_id
      WHERE dp.id = $1
    `, [driverId]);

    if (driverRes.rows.length === 0) return res.status(404).json({ error: 'Motorista não encontrado' });
    const driver = driverRes.rows[0];
    console.log('[CONTRATO] Motorista:', driver.nome, '| Carro:', driver.car_marca, driver.car_modelo);

    if (!driver.car_id) return res.status(400).json({ error: 'Motorista sem carro atribuído' });

    // Busca dados do locador (settings)
    const settingsRes = await pool.query(
      "SELECT chave, valor FROM settings WHERE chave LIKE 'locador_%'"
    );
    const settings = {};
    settingsRes.rows.forEach(r => { settings[r.chave] = r.valor; });
    console.log('[CONTRATO] Settings locador encontradas:', Object.keys(settings).length);

    // Auto-gerar extenso
    const { valorPorExtenso } = require('../utils/numberToWords');
    const { gerarContrato } = require('../services/ContratoService');

    const valorSemanal = parseFloat(driver.valor_semanal || 0);
    const valorCaucao = parseFloat(driver.valor_caucao || 0);
    const valorSemanalFmt = valorSemanal.toFixed(2).replace('.', ',');
    const valorCaucaoFmt = valorCaucao.toFixed(2).replace('.', ',');

    const data = {
      locador_nome: settings.locador_nome || 'NOME DO LOCADOR',
      locador_cpf: settings.locador_cpf || '_______________',
      locador_endereco: settings.locador_endereco || '_______________',
      locador_email: settings.locador_email || '_______________',
      locatario_nome: driver.nome,
      locatario_cpf: driver.cpf,
      locatario_endereco: extraData.locatario_endereco || driver.endereco_completo || '_______________',
      veiculo_marca_modelo: (driver.car_marca || '') + ' ' + (driver.car_modelo || ''),
      veiculo_cor: driver.car_cor || '_______________',
      veiculo_ano: driver.car_ano ? String(driver.car_ano) : '_______________',
      veiculo_placa: driver.car_placa || '_______________',
      veiculo_renavam: driver.car_renavam || '_______________',
      valor_semanal: valorSemanalFmt,
      valor_semanal_extenso: valorPorExtenso(valorSemanal),
      dia_pagamento: extraData.dia_pagamento || driver.dia_cobranca || 'quinta',
      valor_caucao: valorCaucaoFmt,
      valor_caucao_extenso: valorPorExtenso(valorCaucao),
      cidade_comarca: settings.locador_cidade || 'JARAGUA DO SUL - SC',
      data_contrato: extraData.data_contrato || new Date().toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' }),
    };

    // Buscar cláusulas ativas do banco
    const clausesRes = await pool.query('SELECT titulo, conteudo FROM contract_clauses WHERE ativo = true ORDER BY ordem');
    const clauses = clausesRes.rows;
    console.log('[CONTRATO] Cláusulas encontradas:', clauses.length);

    if (clauses.length === 0) {
      return res.status(400).json({ error: 'Nenhuma cláusula de contrato cadastrada. Acesse Configurações > Cláusulas e adicione as cláusulas.' });
    }

    console.log('[CONTRATO] Gerando PDF...');
    const buffer = await gerarContrato(data, clauses);
    console.log('[CONTRATO] PDF gerado, tamanho:', buffer.length, 'bytes');

    // Salva o contrato como arquivo PDF
    const fs = require('fs');
    const pathMod = require('path');
    const uploadsDir = process.env.UPLOADS_DIR
      ? pathMod.join(process.env.UPLOADS_DIR, 'contracts')
      : pathMod.join(__dirname, '..', '..', 'uploads', 'contracts');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

    const nomeArq = `contrato_${driver.nome?.replace(/\s+/g, '_')}.pdf`;
    const fileName = `contrato_${driverId}_${Date.now()}.pdf`;
    const filePath = pathMod.join(uploadsDir, fileName);
    fs.writeFileSync(filePath, buffer);
    console.log('[CONTRATO] Arquivo salvo:', filePath);

    // Tenta Cloudinary
    const { uploadToCloud: uploadAdminContract, isConfigured: isAdminCloud } = require('../utils/cloudinary');
    let caminho = `/uploads/contracts/${fileName}`;
    if (isAdminCloud()) {
      const cloudUrl = await uploadAdminContract(filePath, 'contracts');
      if (cloudUrl) caminho = cloudUrl;
    }

    // Salva na tabela documents
    await pool.query(`
      INSERT INTO documents (user_id, tipo, nome_arquivo, caminho, mime_type, tamanho)
      VALUES ($1, 'contrato_gerado', $2, $3, 'application/pdf', $4)
    `, [driver.user_id, nomeArq, caminho, buffer.length]);
    console.log('[CONTRATO] Documento salvo no banco');

    // Monta link WhatsApp
    const telefone = (driver.telefone || '').replace(/\D/g, '');
    let whatsappLink = null;
    if (telefone.length >= 10) {
      const tel = telefone.startsWith('55') ? telefone : '55' + telefone;
      const msg = encodeURIComponent(
        `Olá ${driver.nome}! Seu contrato de locação do veículo ${(driver.car_marca || '')} ${(driver.car_modelo || '')} está pronto.\n\n` +
        `*Instruções:*\n` +
        `1. Baixe o PDF do contrato (enviado por email ou disponível no sistema)\n` +
        `2. Acesse assinador.iti.br ou use o app Gov.br\n` +
        `3. Assine digitalmente o contrato\n` +
        `4. Acesse a IMP Locadora com seu token: *${driver.token_externo || ''}*\n` +
        `5. Faça upload do contrato assinado\n\n` +
        `Qualquer dúvida, estou à disposição!`
      );
      whatsappLink = `https://wa.me/${tel}?text=${msg}`;
    }

    // ENVIA O PDF PRIMEIRO (antes do email!)
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${nomeArq}"`);
    res.setHeader('X-WhatsApp-Link', whatsappLink || '');
    res.send(buffer);
    console.log('[CONTRATO] PDF enviado ao cliente');

    // Envia email em background via Resend
    if (!driver.email) {
      console.warn('[CONTRATO] Email não enviado: motorista sem email cadastrado');
    } else if (!process.env.RESEND_API_KEY) {
      console.warn('[CONTRATO] Email não enviado: RESEND_API_KEY não configurada');
    } else {
      const veiculo = [driver.car_marca, driver.car_modelo, driver.car_placa].filter(Boolean).join(' ');
      sendEmail({
        to: driver.email,
        subject: 'IMP Locadora - Seu Contrato de Locacao',
        html: `
          <h2>Olá ${driver.nome}!</h2>
          <p>Seu contrato de locação do veículo <strong>${veiculo}</strong> está em anexo.</p>
          <h3>Instruções para assinatura:</h3>
          <ol>
            <li>Baixe o PDF anexo</li>
            <li>Acesse <a href="https://assinador.iti.br">assinador.iti.br</a> ou use o app <strong>Gov.br</strong></li>
            <li>Faça login com sua conta Gov.br (nível Prata ou Ouro)</li>
            <li>Selecione o PDF do contrato e assine digitalmente</li>
            <li>Acesse a IMP Locadora com seu token <strong>${driver.token_externo || ''}</strong></li>
            <li>Na área de Documentos, faça upload do contrato assinado</li>
          </ol>
          <p>Qualquer dúvida, entre em contato!</p>
          <p><strong>IMP Locadora</strong></p>
        `,
        attachment: { filename: nomeArq, buffer, mime: 'application/pdf' },
      }).then(() => {
        console.log(`[CONTRATO] Email enviado para ${driver.email}`);
      }).catch(emailErr => {
        console.error('[CONTRATO] Erro email (background):', emailErr.message);
      });
    }
  } catch (err) {
    console.error('[CONTRATO] ERRO:', err.message);
    console.error('[CONTRATO] Stack:', err.stack);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || 'Erro interno ao gerar contrato' });
    }
  }
});

// ========== DOCUMENT LOCK (FIXAR) ==========

/**
 * PUT /api/drivers/:driverId/documents/:docId/lock - Admin: fixar/desfixar documento
 */
router.put('/:driverId/documents/:docId/lock', auth, adminOnly, async (req, res) => {
  try {
    const { docId } = req.params;
    const { fixado } = req.body;
    await pool.query('UPDATE documents SET fixado = $1 WHERE id = $2', [fixado !== false, docId]);
    res.json({ message: fixado !== false ? 'Documento fixado' : 'Documento desfixado' });
  } catch (err) {
    console.error('Erro ao fixar documento:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * GET /api/drivers/:driverId/documents - Admin: listar documentos de um motorista (com fixado)
 */
router.get('/:driverId/documents', auth, adminOnly, async (req, res) => {
  try {
    const { driverId } = req.params;
    // Buscar user_id do driver
    const dpRes = await pool.query('SELECT user_id FROM driver_profiles WHERE id = $1', [driverId]);
    if (!dpRes.rows.length) return res.status(404).json({ error: 'Motorista não encontrado' });
    const userId = dpRes.rows[0].user_id;
    const docs = await pool.query(
      'SELECT * FROM documents WHERE user_id = $1 ORDER BY created_at DESC', [userId]
    );
    res.json(docs.rows);
  } catch (err) {
    console.error('Erro ao listar documentos:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// ========== CAR SWAP ==========

/**
 * POST /api/drivers/:id/swap-car - Admin: trocar carro do motorista
 */
router.post('/:id/swap-car', auth, adminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const { new_car_id, motivo } = req.body;
    if (!new_car_id) return res.status(400).json({ error: 'Novo carro é obrigatório' });

    const driver = await pool.query('SELECT * FROM driver_profiles WHERE id = $1', [id]);
    if (driver.rows.length === 0) return res.status(404).json({ error: 'Motorista não encontrado' });

    const oldCarId = driver.rows[0].car_id;

    // Libera carro antigo
    if (oldCarId) {
      await pool.query('UPDATE cars SET disponivel = true WHERE id = $1', [oldCarId]);
    }

    // Atribui novo carro
    await pool.query('UPDATE driver_profiles SET car_id = $1, updated_at = NOW() WHERE id = $2', [new_car_id, id]);
    await pool.query('UPDATE cars SET disponivel = false WHERE id = $1', [new_car_id]);

    // Registra troca
    await pool.query(`
      INSERT INTO car_swaps (driver_id, car_anterior_id, car_novo_id, motivo)
      VALUES ($1, $2, $3, $4)
    `, [id, oldCarId, new_car_id, motivo || null]);

    res.json({ message: 'Carro trocado com sucesso' });
  } catch (err) {
    console.error('Erro ao trocar carro:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * GET /api/drivers/:id/swap-history - Admin: histórico de trocas
 */
router.get('/:id/swap-history', auth, adminOnly, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT cs.*, 
        ca.marca || ' ' || ca.modelo as carro_anterior,
        cn.marca || ' ' || cn.modelo as carro_novo
      FROM car_swaps cs
      LEFT JOIN cars ca ON ca.id = cs.car_anterior_id
      LEFT JOIN cars cn ON cn.id = cs.car_novo_id
      WHERE cs.driver_id = $1
      ORDER BY cs.created_at DESC
    `, [req.params.id]);
    res.json(result.rows);
  } catch (err) {
    console.error('Erro:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

// ========== MANUAL PAYMENT ENTRIES ==========

/**
 * POST /api/drivers/:id/generate-charges - Admin: gerar cobranças retroativas
 * Gera charges proporcionais desde data_inicio até hoje
 */
router.post('/:id/generate-charges', auth, adminOnly, async (req, res) => {
  try {
    const { id } = req.params;
    const { data_inicio, dia_cobranca, valor_semanal, juros_diario } = req.body;

    if (!data_inicio || !dia_cobranca || !valor_semanal) {
      return res.status(400).json({ error: 'data_inicio, dia_cobranca e valor_semanal são obrigatórios' });
    }

    const diasMap = { 'domingo': 0, 'segunda': 1, 'terca': 2, 'quarta': 3, 'quinta': 4, 'sexta': 5, 'sabado': 6 };
    const diaAlvo = diasMap[dia_cobranca];
    if (diaAlvo === undefined) return res.status(400).json({ error: 'dia_cobranca inválido' });

    // Atualiza perfil
    await pool.query(`
      UPDATE driver_profiles SET dia_cobranca = $1, data_inicio = $2, updated_at = NOW() WHERE id = $3
    `, [dia_cobranca, data_inicio, id]);

    const inicio = new Date(data_inicio + 'T00:00:00');
    const hoje = new Date();
    hoje.setHours(23, 59, 59);

    const valorBase = parseFloat(valor_semanal);
    const taxaJuros = parseFloat(juros_diario || 0.5) / 100; // padrão 0.5% ao dia

    // Encontra primeiro vencimento a partir da data de início
    let currentDate = new Date(inicio);
    while (currentDate.getDay() !== diaAlvo) {
      currentDate.setDate(currentDate.getDate() + 1);
    }

    // Primeira semana proporcional
    const diasPrimeiraWeek = Math.ceil((currentDate - inicio) / (1000 * 60 * 60 * 24));
    const charges = [];

    if (diasPrimeiraWeek > 0 && diasPrimeiraWeek < 7) {
      const valorProporcional = Math.round((valorBase / 7) * diasPrimeiraWeek * 100) / 100;
      charges.push({
        semana_ref: currentDate.toISOString().split('T')[0],
        valor_base: valorProporcional,
        proporcional: true,
        dias: diasPrimeiraWeek
      });
    } else {
      charges.push({
        semana_ref: currentDate.toISOString().split('T')[0],
        valor_base: valorBase,
        proporcional: false,
        dias: 7
      });
    }

    // Próximas semanas
    currentDate.setDate(currentDate.getDate() + 7);
    while (currentDate <= hoje) {
      charges.push({
        semana_ref: currentDate.toISOString().split('T')[0],
        valor_base: valorBase,
        proporcional: false,
        dias: 7
      });
      currentDate.setDate(currentDate.getDate() + 7);
    }

    // Insere no banco
    const client = await pool.connect();
    let geradas = 0;
    try {
      await client.query('BEGIN');
      for (const charge of charges) {
        const exists = await client.query(
          'SELECT id FROM weekly_charges WHERE driver_id = $1 AND semana_ref = $2',
          [id, charge.semana_ref]
        );
        if (exists.rows.length > 0) continue;

        const obs = charge.proporcional ? `Proporcional: ${charge.dias} dias` : 'Gerada retroativamente';
        await client.query(`
          INSERT INTO weekly_charges (driver_id, semana_ref, valor_base, valor_final, saldo_devedor, observacoes)
          VALUES ($1, $2, $3, $3, $3, $4)
        `, [id, charge.semana_ref, charge.valor_base, obs]);
        geradas++;
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    res.json({ message: `${geradas} cobranças geradas`, total: charges.length, geradas });
  } catch (err) {
    console.error('Erro ao gerar cobranças:', err);
    res.status(500).json({ error: err.message || 'Erro interno' });
  }
});

/**
 * POST /api/drivers/:id/register-payment - Admin: registrar pagamento que abate dos débitos mais antigos
 * Distribui o valor pelas cobranças em aberto da mais antiga para a mais nova.
 */
router.post('/:id/register-payment', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    const driverId = req.params.id;
    const { valor_pago, data_pagamento, observacoes } = req.body;

    if (!valor_pago || !data_pagamento) {
      return res.status(400).json({ error: 'valor_pago e data_pagamento são obrigatórios' });
    }

    let restante = parseFloat(valor_pago);
    if (restante <= 0) return res.status(400).json({ error: 'Valor deve ser maior que zero' });

    await client.query('BEGIN');

    // Busca cobranças em aberto, da mais antiga para a mais nova
    const charges = await client.query(`
      SELECT id, valor_final, COALESCE(valor_pago_total, 0) as pago_total, saldo_devedor
      FROM weekly_charges
      WHERE driver_id = $1 AND pago = false
      ORDER BY semana_ref ASC
    `, [driverId]);

    if (charges.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Nenhuma cobrança em aberto' });
    }

    const distribuicao = [];

    for (const charge of charges.rows) {
      if (restante <= 0.01) break;

      const saldo = parseFloat(charge.saldo_devedor || (parseFloat(charge.valor_final) - parseFloat(charge.pago_total)));
      if (saldo <= 0.01) continue;

      const abater = Math.min(restante, saldo);
      restante -= abater;

      // Insere entrada de pagamento
      await client.query(`
        INSERT INTO payment_entries (charge_id, driver_id, valor_pago, data_pagamento, observacoes)
        VALUES ($1, $2, $3, $4, $5)
      `, [charge.id, driverId, abater, data_pagamento, observacoes || null]);

      // Recalcula totais da cobrança
      const entries = await client.query('SELECT SUM(valor_pago) as total FROM payment_entries WHERE charge_id = $1', [charge.id]);
      const totalPago = parseFloat(entries.rows[0].total || 0);
      const novoSaldo = Math.max(parseFloat(charge.valor_final) - totalPago, 0);
      const pago = novoSaldo <= 0.01;

      await client.query(`
        UPDATE weekly_charges SET valor_pago_total = $1, saldo_devedor = $2, pago = $3,
          data_pagamento = CASE WHEN $3 THEN $4::TIMESTAMP ELSE data_pagamento END, updated_at = NOW()
        WHERE id = $5
      `, [totalPago, novoSaldo, pago, data_pagamento, charge.id]);

      distribuicao.push({ charge_id: charge.id, valor_abatido: abater, pago, saldo_restante: novoSaldo });
    }

    await client.query('COMMIT');

    res.json({
      message: `Pagamento de R$ ${parseFloat(valor_pago).toFixed(2)} distribuído em ${distribuicao.length} cobrança(s)`,
      distribuicao,
      sobra: restante > 0.01 ? restante : 0,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao registrar pagamento:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/drivers/:id/charges/:chargeId/payment-entry - Admin: registrar pagamento manual
 * Se o valor exceder a cobrança, o excesso é distribuído para as próximas cobranças em aberto.
 */
router.post('/:id/charges/:chargeId/payment-entry', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    const { chargeId } = req.params;
    const driverId = req.params.id;
    const { valor_pago, data_pagamento, observacoes } = req.body;

    if (!valor_pago || !data_pagamento) {
      return res.status(400).json({ error: 'valor_pago e data_pagamento são obrigatórios' });
    }

    await client.query('BEGIN');

    // Busca a cobrança alvo
    const chargeRes = await client.query('SELECT * FROM weekly_charges WHERE id = $1', [chargeId]);
    if (chargeRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cobrança não encontrada' });
    }

    const targetCharge = chargeRes.rows[0];
    const entriesSum = await client.query('SELECT COALESCE(SUM(valor_pago), 0) as total FROM payment_entries WHERE charge_id = $1', [chargeId]);
    const jaPago = parseFloat(entriesSum.rows[0].total);
    const saldoTarget = Math.max(parseFloat(targetCharge.valor_final) - jaPago, 0);

    let valorParaTarget = Math.min(parseFloat(valor_pago), saldoTarget);
    let excesso = parseFloat(valor_pago) - valorParaTarget;

    // Registra pagamento na cobrança alvo
    if (valorParaTarget > 0.01) {
      await client.query(`
        INSERT INTO payment_entries (charge_id, driver_id, valor_pago, data_pagamento, observacoes)
        VALUES ($1, $2, $3, $4, $5)
      `, [chargeId, driverId, valorParaTarget, data_pagamento, observacoes || null]);
    }

    // Recalcula a cobrança alvo
    const recalcTarget = await client.query('SELECT COALESCE(SUM(valor_pago), 0) as total FROM payment_entries WHERE charge_id = $1', [chargeId]);
    const totalPagoTarget = parseFloat(recalcTarget.rows[0].total);
    const saldoFinalTarget = Math.max(parseFloat(targetCharge.valor_final) - totalPagoTarget, 0);
    const pagoTarget = saldoFinalTarget <= 0.01;

    await client.query(`
      UPDATE weekly_charges SET valor_pago_total = $1, saldo_devedor = $2, pago = $3,
        data_pagamento = CASE WHEN $3 THEN $4::TIMESTAMP ELSE data_pagamento END, updated_at = NOW()
      WHERE id = $5
    `, [totalPagoTarget, saldoFinalTarget, pagoTarget, data_pagamento, chargeId]);

    // Distribui excesso para as próximas cobranças em aberto (mais antigas primeiro)
    const distribuicao = [{ charge_id: parseInt(chargeId), valor: valorParaTarget, pago: pagoTarget }];

    if (excesso > 0.01) {
      const nextCharges = await client.query(`
        SELECT id, valor_final, COALESCE(valor_pago_total, 0) as pago_total
        FROM weekly_charges
        WHERE driver_id = $1 AND pago = false AND id != $2
        ORDER BY semana_ref ASC
      `, [driverId, chargeId]);

      for (const nc of nextCharges.rows) {
        if (excesso <= 0.01) break;

        const saldoNc = Math.max(parseFloat(nc.valor_final) - parseFloat(nc.pago_total), 0);
        if (saldoNc <= 0.01) continue;

        const abater = Math.min(excesso, saldoNc);
        excesso -= abater;

        await client.query(`
          INSERT INTO payment_entries (charge_id, driver_id, valor_pago, data_pagamento, observacoes)
          VALUES ($1, $2, $3, $4, $5)
        `, [nc.id, driverId, abater, data_pagamento, `Excesso da cobrança #${chargeId}`]);

        const recalcNc = await client.query('SELECT COALESCE(SUM(valor_pago), 0) as total FROM payment_entries WHERE charge_id = $1', [nc.id]);
        const totalPagoNc = parseFloat(recalcNc.rows[0].total);
        const saldoFinalNc = Math.max(parseFloat(nc.valor_final) - totalPagoNc, 0);
        const pagoNc = saldoFinalNc <= 0.01;

        await client.query(`
          UPDATE weekly_charges SET valor_pago_total = $1, saldo_devedor = $2, pago = $3,
            data_pagamento = CASE WHEN $3 THEN $4::TIMESTAMP ELSE data_pagamento END, updated_at = NOW()
          WHERE id = $5
        `, [totalPagoNc, saldoFinalNc, pagoNc, data_pagamento, nc.id]);

        distribuicao.push({ charge_id: nc.id, valor: abater, pago: pagoNc });
      }
    }

    await client.query('COMMIT');

    res.json({
      total_pago: totalPagoTarget,
      saldo_devedor: saldoFinalTarget,
      pago: pagoTarget,
      distribuicao: distribuicao.length > 1 ? distribuicao : undefined,
      sobra: excesso > 0.01 ? excesso : 0,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erro ao registrar pagamento:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * GET /api/drivers/:id/charges/:chargeId/payment-entries - Admin: listar pagamentos de uma cobrança
 */
router.get('/:id/charges/:chargeId/payment-entries', auth, adminOnly, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM payment_entries WHERE charge_id = $1 ORDER BY data_pagamento',
      [req.params.chargeId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Erro:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * PATCH /api/drivers/:id/charges/:chargeId/date - Admin: alterar vencimento (semana_ref) de uma cobrança
 * FIX 2026-12-08: permite corrigir a data na mão.
 */
router.patch('/:id/charges/:chargeId/date', auth, adminOnly, async (req, res) => {
  try {
    const { id, chargeId } = req.params;
    const { semana_ref } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(semana_ref || ''))) {
      return res.status(400).json({ error: 'Data inválida (use AAAA-MM-DD)' });
    }
    const ch = await pool.query('SELECT id, pago, to_char(semana_ref, \'YYYY-MM-DD\') AS ref FROM weekly_charges WHERE id = $1 AND driver_id = $2', [chargeId, id]);
    if (ch.rows.length === 0) return res.status(404).json({ error: 'Cobrança não encontrada' });
    // Pendência vencida não pode ser jogada para o futuro (sumiria do saldo devedor)
    const hojeStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    if (!ch.rows[0].pago && ch.rows[0].ref <= hojeStr && semana_ref > hojeStr) {
      return res.status(400).json({ error: 'Cobrança vencida não pode ir para data futura: ela sumiria do débito do motorista' });
    }
    const conflito = await pool.query('SELECT id FROM weekly_charges WHERE driver_id = $1 AND semana_ref = $2 AND id <> $3', [id, semana_ref, chargeId]);
    if (conflito.rows.length > 0) return res.status(409).json({ error: `Já existe uma cobrança em ${semana_ref.split('-').reverse().join('/')}` });
    await pool.query('UPDATE weekly_charges SET semana_ref = $1, updated_at = NOW() WHERE id = $2', [semana_ref, chargeId]);
    await pool.query(
      `INSERT INTO audit_log (user_id, user_email, acao, recurso, recurso_id, ip, via)
       VALUES ($1, $2, 'cobranca_data_alterada', 'weekly_charges', $3, $4, 'api')`,
      [req.user.id, req.user.email || null, String(chargeId), req.ip || null]
    ).catch((e) => console.warn('audit_log cobranca_data_alterada:', e.message));
    res.json({ message: 'Vencimento alterado', de: ch.rows[0].ref, para: semana_ref });
  } catch (err) {
    console.error('Erro ao alterar vencimento:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * DELETE /api/drivers/:id/charges/:chargeId - Admin: excluir cobrança
 */
router.delete('/:id/charges/:chargeId', auth, adminOnly, async (req, res) => {
  const client = await pool.connect();
  try {
    const { chargeId } = req.params;
    await client.query('BEGIN');

    // Remove dependências e cobrança numa transação atômica.
    // Se qualquer passo falhar, ROLLBACK garante que nada some pela metade
    // (antes ficavam pagamentos órfãos se conexão caísse entre as queries).
    await client.query('DELETE FROM payment_entries WHERE charge_id = $1', [chargeId]);
    await client.query('DELETE FROM abatimentos WHERE charge_id = $1', [chargeId]);
    await client.query('DELETE FROM acrescimos WHERE charge_id = $1', [chargeId]);
    await client.query('DELETE FROM payments WHERE charge_id = $1', [chargeId]);
    await client.query('DELETE FROM weekly_charges WHERE id = $1', [chargeId]);

    await client.query('COMMIT');
    res.json({ message: 'Cobrança excluída' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Erro ao excluir cobrança:', err);
    res.status(500).json({ error: 'Erro interno' });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/drivers/:id/charges/:chargeId/payment-entries/:entryId
 */
router.delete('/:id/charges/:chargeId/payment-entries/:entryId', auth, adminOnly, async (req, res) => {
  try {
    await pool.query('DELETE FROM payment_entries WHERE id = $1', [req.params.entryId]);

    // Recalcula
    const entries = await pool.query('SELECT SUM(valor_pago) as total FROM payment_entries WHERE charge_id = $1', [req.params.chargeId]);
    const totalPago = parseFloat(entries.rows[0].total || 0);
    const charge = await pool.query('SELECT valor_final FROM weekly_charges WHERE id = $1', [req.params.chargeId]);
    const valorFinal = parseFloat(charge.rows[0]?.valor_final || 0);
    const saldo = Math.max(valorFinal - totalPago, 0);

    await pool.query(`
      UPDATE weekly_charges SET valor_pago_total = $1, saldo_devedor = $2, pago = $3, updated_at = NOW()
      WHERE id = $4
    `, [totalPago, saldo, saldo <= 0.01, req.params.chargeId]);

    res.json({ message: 'Pagamento removido' });
  } catch (err) {
    console.error('Erro:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

/**
 * POST /api/drivers/:id/recalculate-interest - Admin: recalcular juros
 * Pega saldo devedor de cada semana e acumula juros nas próximas
 */
router.post('/:id/recalculate-interest', auth, adminOnly, async (req, res) => {
  try {
    const { juros_diario } = req.body;
    const taxa = parseFloat(juros_diario || 0.5) / 100;

    const charges = await pool.query(
      'SELECT * FROM weekly_charges WHERE driver_id = $1 ORDER BY semana_ref ASC',
      [req.params.id]
    );

    let jurosPendente = 0;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < charges.rows.length; i++) {
        const ch = charges.rows[i];
        const valorBase = parseFloat(ch.valor_base);
        const valorFinal = valorBase + jurosPendente;
        const totalPago = parseFloat(ch.valor_pago_total || 0);
        const saldo = Math.max(valorFinal - totalPago, 0);
        const pago = saldo <= 0.01;

        await client.query(`
          UPDATE weekly_charges SET juros_acumulados = $1, valor_final = $2, saldo_devedor = $3, pago = $4, updated_at = NOW()
          WHERE id = $5
        `, [jurosPendente, valorFinal, saldo, pago, ch.id]);

        // Calcula juros para próxima semana baseado no saldo
        if (saldo > 0 && i < charges.rows.length - 1) {
          const nextRef = new Date(charges.rows[i + 1].semana_ref);
          const thisRef = new Date(ch.semana_ref);
          const diasAtraso = Math.max(Math.ceil((nextRef - thisRef) / (1000 * 60 * 60 * 24)), 0);
          jurosPendente = Math.round(saldo * taxa * diasAtraso * 100) / 100;
        } else {
          jurosPendente = 0;
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    res.json({ message: 'Juros recalculados' });
  } catch (err) {
    console.error('Erro ao recalcular juros:', err);
    res.status(500).json({ error: 'Erro interno' });
  }
});

module.exports = router;
