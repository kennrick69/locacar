import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { driversAPI, carsAPI } from '../../services/api';
import { toast } from 'react-toastify';
import {
  ArrowLeft, CheckCircle2, XCircle, Clock, Car, FileText,
  Eye, X, Shield, UserCheck, AlertCircle, Plus, Banknote,
  Check, Download, Upload, Pencil, Save, Calendar, User, Trash2,
  RefreshCw, ArrowRightLeft, History, DollarSign, ChevronDown, ChevronUp,
  Lock, Unlock, Camera, Receipt
} from 'lucide-react';

const STATUS_BADGE = {
  pendente: 'bg-gray-100 text-gray-700', em_analise: 'bg-yellow-100 text-yellow-800',
  aprovado: 'bg-blue-100 text-blue-800', reprovado: 'bg-red-100 text-red-800',
  ativo: 'bg-green-100 text-green-800', inadimplente: 'bg-red-100 text-red-800',
  rescindido: 'bg-gray-200 text-gray-600', recolhido: 'bg-gray-200 text-gray-600',
};

const DIAS_SEMANA = [
  { value: 'segunda', label: 'Segunda-feira' }, { value: 'terca', label: 'Terça-feira' },
  { value: 'quarta', label: 'Quarta-feira' }, { value: 'quinta', label: 'Quinta-feira' },
  { value: 'sexta', label: 'Sexta-feira' }, { value: 'sabado', label: 'Sábado' },
  { value: 'domingo', label: 'Domingo' },
];

const DOC_TYPES = [
  { tipo: 'cnh', label: 'CNH-e (Digital)' }, { tipo: 'comprovante', label: 'Comprovante End.' },
  { tipo: 'selfie', label: 'Selfie c/ Doc' }, { tipo: 'perfil_app', label: 'Print Uber/99' },
  { tipo: 'contrato', label: 'Contrato Locação' }, { tipo: 'nota_fiscal', label: 'Nota Fiscal' },
  { tipo: 'outro', label: 'Outro Doc' },
];

const fmt = (v) => parseFloat(v || 0).toFixed(2).replace('.', ',');
// FIX 2026-12-08: coluna DATE chega como meia-noite UTC; new Date() em BRT mostrava 1 dia antes
const fmtDia = (d) => { if (!d) return '—'; const s = String(d); if (/^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?Z)?$/.test(s)) return s.slice(0, 10).split('-').reverse().join('/'); return new Date(d).toLocaleDateString('pt-BR'); };
const fmtDate = fmtDia;

export default function AdminDriverDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [driver, setDriver] = useState(null);
  const [allCars, setAllCars] = useState([]);
  const [adminDocs, setAdminDocs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [processing, setProcessing] = useState(false);

  // Edit mode
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState({});
  const [saving, setSaving] = useState(false);

  // Charge modal
  const [chargeModal, setChargeModal] = useState(false);
  const [chargeForm, setChargeForm] = useState({ semana_ref: '', valor_base: '', observacoes: '', titulo: '' });

  // Acréscimo
  const [acrescimoChargeId, setAcrescimoChargeId] = useState(null);
  const [acrescimoForm, setAcrescimoForm] = useState({ descricao: '', valor: '' });

  // Approve/Reject
  const [approveModal, setApproveModal] = useState(false);
  const [selectedCar, setSelectedCar] = useState('');
  const [rejectModal, setRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState('');

  // Settlement
  const [settlementModal, setSettlementModal] = useState(false);
  const [settlementForm, setSettlementForm] = useState({ debitos_pendentes: 0, multas_acumuladas: 0, danos: 0, outros_descontos: 0, observacoes: '' });

  // Upload doc
  const [uploading, setUploading] = useState(false);
  const docInputRef = useRef(null);
  const [uploadTipo, setUploadTipo] = useState('');

  // Contract
  const [contractModal, setContractModal] = useState(false);
  const [contractForm, setContractForm] = useState({});
  const [generatingContract, setGeneratingContract] = useState(false);

  // Delete
  const [deleteConfirm, setDeleteConfirm] = useState(false);

  // Step navigation
  const [openSteps, setOpenSteps] = useState({});
  const [viewMode, setViewMode] = useState('auto'); // 'auto', 'etapas', 'financeiro'

  // === NEW: Car Swap ===
  const [swapModal, setSwapModal] = useState(false);
  const [swapCarId, setSwapCarId] = useState('');
  const [swapMotivo, setSwapMotivo] = useState('');
  const [swapHistory, setSwapHistory] = useState([]);
  const [showSwapHistory, setShowSwapHistory] = useState(false);

  // === NEW: Generate Charges ===
  const [genChargesModal, setGenChargesModal] = useState(false);
  const [genForm, setGenForm] = useState({ data_inicio: '', dia_cobranca: 'segunda', valor_semanal: '', juros_diario: '0.5' });

  // === NEW: Payment Entry ===
  const [paymentEntryModal, setPaymentEntryModal] = useState(null); // charge object
  const [paymentForm, setPaymentForm] = useState({ valor_pago: '', data_pagamento: '', observacoes: '' });

  // === NEW: Register Global Payment ===
  const [registerPayModal, setRegisterPayModal] = useState(false);
  const [registerPayForm, setRegisterPayForm] = useState({ valor_pago: '', data_pagamento: new Date().toISOString().split('T')[0], observacoes: '' });
  const [registeringPay, setRegisteringPay] = useState(false);
  const [paymentEntries, setPaymentEntries] = useState([]);
  const [loadingEntries, setLoadingEntries] = useState(false);

  // === NEW: Expanded charge ===
  // Default: todas as cobranças abertas. Click contrai só aquela (funciona como separador de semanas).
  const [collapsedCharges, setCollapsedCharges] = useState(() => new Set());

  // === NEW: Manutenção lançada pelo admin ===
  const [manutModal, setManutModal] = useState(null); // charge object
  const [manutForm, setManutForm] = useState({ descricao: '', valor: '', nota: null });
  const [manutSaving, setManutSaving] = useState(false);

  useEffect(() => { loadData(); }, [id]);

  const loadData = async () => {
    try {
      const [driverRes, carsRes] = await Promise.all([driversAPI.get(id), carsAPI.listAll()]);
      setDriver(driverRes.data);
      setAllCars(carsRes.data);
      initEditForm(driverRes.data);
      if (driverRes.data.car_swaps) setSwapHistory(driverRes.data.car_swaps);
      if (driverRes.data.charges) {
        const pending = driverRes.data.charges.filter(c => !c.pago);
        // FIX 2026-07-09: multa_diferida→acumula multa de TODAS as cobranças
        // (as pagas também têm multa registrada mas não cobrada — vira dívida na rescisão)
        const todasMultas = driverRes.data.charges
          .reduce((s, c) => s + parseFloat(c.multa || 0), 0);
        const debitosPend = pending
          .reduce((s, c) => s + Math.max(parseFloat(c.valor_final || 0) - parseFloat(c.valor_pago_total || 0), 0), 0);
        setSettlementForm(prev => ({
          ...prev,
          debitos_pendentes: debitosPend.toFixed(2),
          multas_acumuladas: todasMultas.toFixed(2),
        }));
      }
      // Carregar documentos com status fixado
      try {
        const docsRes = await driversAPI.getDocuments(id);
        setAdminDocs(docsRes.data);
      } catch (e) { /* fallback: docs já vêm no driver.documents */ }
    } catch (err) {
      toast.error('Erro ao carregar motorista');
      navigate('/admin/motoristas');
    } finally { setLoading(false); }
  };

  const initEditForm = (d) => {
    setEditForm({
      nome: d.nome || '', cpf: d.cpf || '', telefone: d.telefone || '', email: d.email || '',
      rg: d.rg || '', endereco_completo: d.endereco_completo || '',
      car_id: d.car_id || '', dia_cobranca: d.dia_cobranca || 'segunda', observacoes: d.motivo_reprovacao || '',
    });
  };

  // ========== SAVE EDIT ==========
  const handleSaveEdit = async () => {
    setSaving(true);
    try {
      const upd = await driversAPI.updateDriver(id, {
        nome: editForm.nome, cpf: editForm.cpf, telefone: editForm.telefone, email: editForm.email,
        rg: editForm.rg, endereco_completo: editForm.endereco_completo,
        car_id: editForm.car_id || null, dia_cobranca: editForm.dia_cobranca, observacoes: editForm.observacoes,
      });
      toast.success('Dados atualizados!');
      // FIX 2026-12-08: aviso das cobranças movidas ao trocar o dia de cobrança
      const fmtD = (r) => `${String(r).slice(8, 10)}/${String(r).slice(5, 7)}`;
      const movidas = upd?.data?.cobrancas_movidas || [];
      const naoMovidas = upd?.data?.cobrancas_nao_movidas || [];
      if (movidas.length > 0) toast.success(`${movidas.length} cobrança(s) movida(s): ${movidas.map(m => `${fmtD(m.de)} → ${fmtD(m.para)}`).join(', ')}`);
      if (naoMovidas.length > 0) toast.warning(`${naoMovidas.length} cobrança(s) NÃO movida(s): ${naoMovidas.map(m => `${fmtD(m.semana_ref)} (${m.motivo})`).join(', ')}`);
      setEditing(false);
      await loadData();
    } catch (err) { toast.error(err.response?.data?.error || 'Erro ao salvar'); }
    finally { setSaving(false); }
  };

  // ========== EXISTING ACTIONS ==========
  const handleApprove = async () => { setProcessing(true); try { await driversAPI.approve(id, { car_id: selectedCar || null }); toast.success('Aprovado!'); setApproveModal(false); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } finally { setProcessing(false); } };
  const handleReject = async () => { setProcessing(true); try { await driversAPI.reject(id, { motivo: rejectReason }); toast.success('Reprovado'); setRejectModal(false); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } finally { setProcessing(false); } };
  const handleConfirmContract = async () => { try { await driversAPI.confirmContract(id); toast.success('Contrato confirmado!'); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } };
  const handleActivate = async () => { try { await driversAPI.activate(id); toast.success('Ativado!'); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } };
  const handleConfirmCaucao = async () => { if (!confirm('Confirmar o pagamento da caução manualmente?')) return; try { await driversAPI.confirmCaucao(id); toast.success('Caução confirmada manualmente!'); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } };
  const handleLiberarCaucao = async () => {
    const isLiberada = driver.caucao_liberada;
    const msg = isLiberada
      ? 'Revogar liberação da caução? O motorista precisará pagar para prosseguir.'
      : 'Liberar o motorista sem pagamento da caução? Ele poderá ser ativado e seguir as demais etapas.';
    if (!confirm(msg)) return;
    try {
      await driversAPI.liberarCaucao(id, !isLiberada);
      toast.success(isLiberada ? 'Liberação revogada' : 'Caução liberada! Motorista pode prosseguir.');
      await loadData();
    } catch (e) { toast.error(e.response?.data?.error || 'Erro'); }
  };
  const handleLockDoc = async (docId, fixado) => {
    try {
      await driversAPI.lockDocument(id, docId, fixado);
      toast.success(fixado ? 'Documento fixado!' : 'Documento desfixado');
      await loadData();
    } catch (e) { toast.error('Erro ao fixar documento'); }
  };
  const handleCreateCharge = async () => { if (!chargeForm.semana_ref || !chargeForm.valor_base) return toast.warning('Preencha semana e valor'); setProcessing(true); try { await driversAPI.createCharge(id, chargeForm); toast.success('Cobrança criada!'); setChargeModal(false); setChargeForm({ semana_ref: '', valor_base: '', observacoes: '', titulo: '' }); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } finally { setProcessing(false); } };
  const handleReconciliar = async () => {
    if (!window.confirm(
      'Reconciliar as cobranças deste motorista?\n\n' +
      'O sistema vai:\n' +
      '• Recalcular valor_final respeitando multa diferida\n' +
      '• Marcar cobranças pagas quando pagamento cobrir o novo total\n' +
      '• Propagar sobrepagamento como crédito na próxima semana'
    )) return;
    try {
      const res = await driversAPI.reconciliar(id);
      const r = res?.data?.resumo || {};
      toast.success(
        `Reconciliado — ${r.cobrancas_recalculadas || 0} recalc, ` +
        `R$ ${Number(r.credito_propagado || 0).toFixed(2)} de crédito propagado`
      );
      await loadData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Erro ao reconciliar');
    }
  };

  const handleDeleteAbatimento = async (abat) => {
    const desc = abat.descricao || 'sem descrição';
    const valorFmt = `R$ ${Number(abat.valor).toFixed(2)}`;
    if (!window.confirm(
      `Apagar ${abat.aprovado ? 'manutenção/abatimento' : 'solicitação'} "${desc}" (${valorFmt})?\n\n` +
      (abat.aprovado
        ? 'Isso vai reverter o abatimento: o valor volta para a cobrança, a cobrança pode ser reaberta se estava paga, e o crédito propagado é desfeito.'
        : 'A solicitação será removida.')
    )) return;
    try {
      const res = await driversAPI.deleteAbatimento(id, abat.id);
      const d = res?.data || {};
      const partes = ['Removido'];
      if (d.era_aprovado) partes.push('cobrança recalculada');
      if (d.credito_revertido > 0.01) partes.push(`R$ ${Number(d.credito_revertido).toFixed(2)} de crédito desfeito`);
      toast.success(partes.join(' — '));
      await loadData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Erro ao apagar');
    }
  };

  const handleAddManutencao = async () => {
    if (!manutModal || !manutForm.descricao || !manutForm.valor) {
      return toast.warning('Preencha descrição e valor');
    }
    setManutSaving(true);
    try {
      const fd = new FormData();
      fd.append('descricao', manutForm.descricao);
      fd.append('valor', manutForm.valor);
      if (manutForm.nota) fd.append('nota', manutForm.nota);
      const res = await driversAPI.addManutencao(id, manutModal.id, fd);
      const d = res?.data || {};
      const partes = ['Manutenção lançada'];
      if (d.cobranca_marcada_paga) partes.push('cobrança quitada');
      if (d.credito_gerado > 0.01) {
        const cred = `R$ ${Number(d.credito_gerado).toFixed(2)}`;
        if (d.credito_aplicado_em?.semana_ref) {
          partes.push(`${cred} creditado em ${d.credito_aplicado_em.semana_ref}`);
        } else {
          partes.push(`${cred} de crédito gerado`);
        }
      }
      toast.success(partes.join(' — '));
      setManutModal(null);
      setManutForm({ descricao: '', valor: '', nota: null });
      await loadData();
    } catch (e) {
      toast.error(e.response?.data?.error || 'Erro ao lançar manutenção');
    } finally {
      setManutSaving(false);
    }
  };

  const handleApproveAbatimento = async (abatId) => {
    try {
      const res = await driversAPI.approveAbatimento(id, abatId);
      const d = res?.data || {};
      const partes = ['Abatimento aprovado'];
      if (d.cobranca_marcada_paga) partes.push('cobrança quitada automaticamente');
      if (d.credito_gerado > 0.01) {
        const cred = `R$ ${Number(d.credito_gerado).toFixed(2)}`;
        if (d.credito_aplicado_em?.semana_ref) {
          partes.push(`${cred} de crédito aplicado na semana de ${d.credito_aplicado_em.semana_ref}`);
        } else {
          partes.push(`${cred} de crédito gerado (será aplicado na próxima cobrança)`);
        }
      }
      toast.success(partes.join(' — '));
      await loadData();
    } catch (e) { toast.error(e.response?.data?.error || 'Erro'); }
  };
  const handleAddAcrescimo = async () => { if (!acrescimoForm.descricao || !acrescimoForm.valor) return toast.warning('Preencha'); try { await driversAPI.addAcrescimo(id, { charge_id: acrescimoChargeId, descricao: acrescimoForm.descricao, valor: parseFloat(acrescimoForm.valor) }); toast.success('Acréscimo adicionado!'); setAcrescimoChargeId(null); setAcrescimoForm({ descricao: '', valor: '' }); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } };
  const handleRemoveAcrescimo = async (acrescimoId) => { try { await driversAPI.removeAcrescimo(id, acrescimoId); toast.success('Removido!'); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); } };

  const triggerDocUpload = (tipo) => { setUploadTipo(tipo); setTimeout(() => docInputRef.current?.click(), 50); };
  const handleDocUpload = async (e) => {
    const file = e.target.files?.[0]; if (!file || !uploadTipo) return;
    setUploading(true);
    try { const fd = new FormData(); fd.append('arquivo', file); await driversAPI.adminUploadDoc(id, uploadTipo, fd); toast.success(`${uploadTipo.toUpperCase()} enviado!`); await loadData(); } catch (e) { toast.error(e.response?.data?.error || 'Erro'); }
    finally { setUploading(false); setUploadTipo(''); if (docInputRef.current) docInputRef.current.value = ''; }
  };

  const handleSettlement = async () => { setProcessing(true); try { await fetch(`/api/drivers/${id}/settlement`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('implocadora_token')}` }, body: JSON.stringify(settlementForm) }); toast.success('Rescisão processada!'); setSettlementModal(false); await loadData(); } catch (e) { toast.error('Erro na rescisão'); } finally { setProcessing(false); } };

  const openContractModal = () => {
    setContractForm({ locatario_endereco: driver.endereco_completo || '', data_contrato: new Date().toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' }) });
    setContractModal(true);
  };

  const handleGenerateContract = async () => {
    setGeneratingContract(true);
    try {
      const res = await driversAPI.generateContract(id, contractForm);
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob); const a = document.createElement('a');
      a.href = url; a.download = `contrato_${driver.nome?.replace(/\s+/g, '_')}.pdf`; a.click();
      URL.revokeObjectURL(url);

      // Abrir WhatsApp se disponível
      const whatsLink = res.headers?.['x-whatsapp-link'];
      if (whatsLink) {
        toast.success('Contrato gerado! Abrindo WhatsApp...', { autoClose: 3000 });
        setTimeout(() => window.open(whatsLink, '_blank'), 1500);
      } else {
        toast.success('Contrato PDF gerado e email enviado!');
      }
      setContractModal(false);
    } catch (err) {
      // responseType blob - precisa ler o erro do blob
      let msg = 'Erro ao gerar contrato';
      try {
        if (err.response?.data instanceof Blob) {
          const text = await err.response.data.text();
          const json = JSON.parse(text);
          msg = json.error || msg;
        } else if (err.response?.data?.error) {
          msg = err.response.data.error;
        }
      } catch (_) {}
      console.error('Erro contrato:', err.response?.status, msg);
      toast.error(msg);
    }
    finally { setGeneratingContract(false); }
  };

  const handleDeleteDriver = async () => {
    setProcessing(true);
    try { await driversAPI.deleteDriver(id); toast.success('Motorista excluído!'); navigate('/admin/motoristas'); }
    catch (err) { toast.error(err.response?.data?.error || 'Erro ao excluir'); }
    finally { setProcessing(false); setDeleteConfirm(false); }
  };

  // ========== NEW: CAR SWAP ==========
  const handleSwapCar = async () => {
    if (!swapCarId) return toast.warning('Selecione o novo carro');
    setProcessing(true);
    try {
      await driversAPI.swapCar(id, { new_car_id: parseInt(swapCarId), motivo: swapMotivo });
      toast.success('Carro trocado! Novo contrato necessário.');
      setSwapModal(false); setSwapCarId(''); setSwapMotivo('');
      await loadData();
    } catch (e) { toast.error(e.response?.data?.error || 'Erro ao trocar carro'); }
    finally { setProcessing(false); }
  };

  // ========== NEW: GENERATE CHARGES ==========
  const handleGenerateCharges = async () => {
    if (!genForm.data_inicio || !genForm.dia_cobranca || !genForm.valor_semanal) return toast.warning('Preencha todos os campos');
    setProcessing(true);
    try {
      const res = await driversAPI.generateCharges(id, genForm);
      toast.success(`${res.data.geradas} cobranças geradas!`);
      setGenChargesModal(false);
      await loadData();
    } catch (e) { toast.error(e.response?.data?.error || 'Erro ao gerar'); }
    finally { setProcessing(false); }
  };

  // ========== NEW: PAYMENT ENTRY ==========
  const openPaymentEntry = async (charge) => {
    setPaymentEntryModal(charge);
    setPaymentForm({ valor_pago: '', data_pagamento: new Date().toISOString().split('T')[0], observacoes: '' });
    // Load existing entries
    setLoadingEntries(true);
    try {
      const res = await driversAPI.getPaymentEntries(id, charge.id);
      setPaymentEntries(res.data);
    } catch { setPaymentEntries([]); }
    finally { setLoadingEntries(false); }
  };

  const handleAddPaymentEntry = async () => {
    if (!paymentForm.valor_pago || !paymentForm.data_pagamento) return toast.warning('Informe valor e data');
    setProcessing(true);
    try {
      await driversAPI.addPaymentEntry(id, paymentEntryModal.id, paymentForm);
      toast.success('Pagamento registrado!');
      // Reload entries
      const res = await driversAPI.getPaymentEntries(id, paymentEntryModal.id);
      setPaymentEntries(res.data);
      setPaymentForm({ valor_pago: '', data_pagamento: paymentForm.data_pagamento, observacoes: '' });
      await loadData();
    } catch (e) { toast.error(e.response?.data?.error || 'Erro'); }
    finally { setProcessing(false); }
  };

  const handleDeletePaymentEntry = async (entryId) => {
    try {
      await driversAPI.deletePaymentEntry(id, paymentEntryModal.id, entryId);
      toast.success('Removido');
      const res = await driversAPI.getPaymentEntries(id, paymentEntryModal.id);
      setPaymentEntries(res.data);
      await loadData();
    } catch (e) { toast.error('Erro ao remover'); }
  };

  // ========== NEW: RECALCULATE INTEREST ==========
  const handleRecalculateInterest = async () => {
    setProcessing(true);
    try {
      await driversAPI.recalculateInterest(id, { juros_diario: genForm.juros_diario || '0.5' });
      toast.success('Juros recalculados!');
      await loadData();
    } catch (e) { toast.error(e.response?.data?.error || 'Erro'); }
    finally { setProcessing(false); }
  };

  const availableCars = allCars.filter(c => c.disponivel || (driver && c.id === driver.car_id));
  const swapAvailableCars = allCars.filter(c => c.disponivel && c.id !== driver?.car_id);

  if (loading) return <div className="flex justify-center items-center h-64"><div className="w-8 h-8 border-4 border-brand-200 border-t-brand-600 rounded-full animate-spin" /></div>;
  if (!driver) return null;

  // Totals
  // FIX 2026-12-08: cobrança com vencimento futuro (não paga) não entra no cobrado/saldo
  const hojeBRStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const chargeFutura = (c) => !c.pago && parseFloat(c.valor_pago_total || c.total_pago || 0) <= 0 && String(c.semana_ref || '').slice(0, 10) > hojeBRStr;
  const totalDevido = (driver.charges || []).filter(c => !chargeFutura(c)).reduce((s, c) => s + parseFloat(c.valor_final || 0), 0);
  const totalPagoGlobal = (driver.charges || []).reduce((s, c) => s + parseFloat(c.valor_pago_total || c.total_pago || 0), 0);
  const saldoGlobal = totalDevido - totalPagoGlobal;
  // FIX 2026-07-09 v2: no modelo novo, o crédito é propagado via payment_entry
  // com origem_charge_id (não mais via credito_anterior). Detecta esses
  // pagamentos "de origem" e subtrai do bruto.
  const creditoBruto = (driver.charges || [])
    .filter((c) => c.pago && parseFloat(c.valor_pago_total || c.total_pago || 0) > parseFloat(c.valor_final || 0) + 0.01)
    .reduce((s, c) => s + (parseFloat(c.valor_pago_total || c.total_pago || 0) - parseFloat(c.valor_final || 0)), 0);
  const creditoJaAplicado = (driver.charges || [])
    .reduce((s, c) => {
      const legado = parseFloat(c.credito_anterior || 0) < 0 ? -parseFloat(c.credito_anterior || 0) : 0;
      const novo = (c.pagamentos_manuais || [])
        .filter((p) => p.origem_charge_id)
        .reduce((ss, p) => ss + parseFloat(p.valor_pago || 0), 0);
      return s + legado + novo;
    }, 0);
  const creditoEscondido = Math.max(creditoBruto - creditoJaAplicado, 0);

  // Step definitions
  const vistoriaDocs = adminDocs.filter(d => d.tipo === 'vistoria_retirada');
  const isAprovado = ['aprovado', 'ativo', 'inadimplente'].includes(driver.status);
  const isAtivo = ['ativo', 'inadimplente'].includes(driver.status);
  const contratoGerado = adminDocs.some(d => d.tipo === 'contrato_gerado');

  const adminSteps = [
    { id: 'dados', label: 'Dados Pessoais', icon: User, done: !!driver.nome && !!driver.cpf && !!driver.car_id },
    { id: 'docs', label: 'Documentos', icon: FileText, done: !!driver.cnh_url && !!driver.comprovante_url && !!driver.perfil_app_url,
      action: driver.status === 'em_analise' ? 'Aprovar/Reprovar' : null },
    { id: 'contrato', label: 'Contrato', icon: FileText, done: !!driver.contrato_url && driver.contrato_confirmado,
      action: !contratoGerado && driver.car_id ? 'Gerar contrato' : driver.contrato_url && !driver.contrato_confirmado ? 'Confirmar contrato' : null },
    { id: 'caucao', label: 'Caução & Ativação', icon: Banknote, done: (driver.caucao_pago || driver.caucao_liberada) && isAtivo,
      action: isAtivo && !driver.caucao_pago && !driver.caucao_liberada
        ? 'Caução pendente — cobrar retroativamente'
        : isAprovado && (driver.caucao_pago || driver.caucao_liberada) && !isAtivo ? 'Ativar motorista' : null },
    { id: 'vistoria', label: 'Vistoria do Veículo', icon: Camera, done: vistoriaDocs.length > 0 && vistoriaDocs.some(d => d.fixado) },
    { id: 'cobrancas', label: 'Cobranças Semanais', icon: Banknote, done: (driver.charges || []).length > 0 },
  ];

  const doneCount = adminSteps.filter(s => s.done).length;

  // Auto-open first step with pending action or first incomplete
  if (Object.keys(openSteps).length === 0) {
    if (isAtivo) {
      // Motoristas ativos: abre cobranças direto
      openSteps['cobrancas'] = true;
    } else {
      const firstAction = adminSteps.find(s => s.action);
      const firstIncomplete = adminSteps.find(s => !s.done);
      const autoOpen = firstAction?.id || firstIncomplete?.id || 'dados';
      openSteps[autoOpen] = true;
    }
  }

  // Modo financeiro: abre cobranças automaticamente
  if (viewMode === 'auto' && isAtivo) {
    // Para motoristas ativos, default é financeiro
  }
  const showEtapas = viewMode === 'etapas' || (!isAtivo && viewMode !== 'financeiro');

  const toggleStep = (id) => setOpenSteps(prev => ({ ...prev, [id]: !prev[id] }));

  // Step wrapper component
  const StepSection = ({ step, idx, children }) => {
    const StepIcon = step.icon;
    const isOpen = openSteps[step.id];
    return (
      <div className={`card transition-all ${isOpen ? 'ring-1 ring-brand-200' : ''}`}>
        <button onClick={() => toggleStep(step.id)} className="w-full flex items-center gap-3">
          <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${
            step.done ? 'bg-green-100' : step.action ? 'bg-yellow-100' : 'bg-gray-100'
          }`}>
            {step.done ? <CheckCircle2 className="w-5 h-5 text-green-600" /> : <StepIcon className={`w-5 h-5 ${step.action ? 'text-yellow-600' : 'text-gray-400'}`} />}
          </div>
          <div className="flex-1 text-left">
            <p className={`text-sm font-semibold ${step.done ? 'text-green-700' : 'text-gray-700'}`}>
              Etapa {idx + 1}: {step.label}
            </p>
            {step.done && <p className="text-xs text-green-500">Concluída ✓</p>}
            {step.action && !step.done && <p className="text-xs text-yellow-600 font-medium">⚠ {step.action}</p>}
          </div>
          {isOpen ? <ChevronUp className="w-5 h-5 text-gray-400" /> : <ChevronDown className="w-5 h-5 text-gray-400" />}
        </button>
        {isOpen && <div className="mt-4 pt-4 border-t border-gray-100">{children}</div>}
      </div>
    );
  };

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto lg:grid lg:grid-cols-[320px_1fr] lg:gap-6 lg:items-start space-y-5 lg:space-y-0">
      {/* ========== SIDEBAR (dados + progresso) — sticky no topo em desktop ========== */}
      <aside className="lg:sticky lg:top-4 space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <button onClick={() => navigate('/admin/motoristas')} className="p-2 hover:bg-gray-100 rounded-lg"><ArrowLeft className="w-5 h-5" /></button>
        <div className="flex-1">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-xl font-bold text-gray-800">{driver.nome}</h1>
            <span className={`text-xs px-2 py-1 rounded-full font-medium ${STATUS_BADGE[driver.status]}`}>{driver.status?.replace('_', ' ')}</span>
          </div>
          <p className="text-sm text-gray-400">{driver.email} · CPF: {driver.cpf}{driver.telefone ? ` · Tel: ${driver.telefone}` : ''}</p>
          {driver.token_externo && <p className="text-xs text-brand-600 font-mono">Token: {driver.token_externo}</p>}
          {driver.interesse_marca && !driver.car_id && (
            <p className="text-xs text-amber-600 mt-0.5">⭐ Interesse: {driver.interesse_marca} {driver.interesse_modelo} {driver.interesse_ano} {driver.interesse_cor}{driver.interesse_placa ? ` (${driver.interesse_placa})` : ''}</p>
          )}
        </div>
        <button
          onClick={() => {
            if (editing) { setEditing(false); return; }
            setEditForm({
              nome: driver.nome || '', cpf: driver.cpf || '', rg: driver.rg || '',
              telefone: driver.telefone || '', email: driver.email || '',
              endereco_completo: driver.endereco_completo || '',
              car_id: driver.car_id || '', dia_cobranca: driver.dia_cobranca || 'segunda',
              observacoes: driver.observacoes || '',
            });
            setEditing(true);
          }}
          className={`p-2 rounded-lg transition-colors ${editing ? 'bg-red-100 text-red-600 hover:bg-red-200' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
          title={editing ? 'Cancelar edição' : 'Editar dados'}
        >
          {editing ? <X className="w-5 h-5" /> : <Pencil className="w-5 h-5" />}
        </button>
        <button
          onClick={() => setDeleteConfirm(true)}
          className="p-2 rounded-lg bg-red-50 text-red-500 hover:bg-red-100 hover:text-red-700 transition-colors"
          title="Excluir motorista"
        >
          <Trash2 className="w-5 h-5" />
        </button>
      </div>

      {/* ========== EDIT FORM ========== */}
      {editing && (
        <div className="card border-2 border-brand-200 space-y-4">
          <h3 className="font-semibold text-gray-800 flex items-center gap-2"><User className="w-4 h-4 text-brand-600" /> Editar Dados</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div><label className="block text-xs text-gray-500 mb-1">Nome *</label><input type="text" value={editForm.nome} onChange={e => setEditForm({...editForm, nome: e.target.value})} className="input-field" /></div>
            <div><label className="block text-xs text-gray-500 mb-1">CPF *</label><input type="text" value={editForm.cpf} onChange={e => setEditForm({...editForm, cpf: e.target.value})} className="input-field" /></div>
            <div><label className="block text-xs text-gray-500 mb-1">RG</label><input type="text" value={editForm.rg} onChange={e => setEditForm({...editForm, rg: e.target.value})} className="input-field" placeholder="0000000 SSP/SC" /></div>
            <div><label className="block text-xs text-gray-500 mb-1">Telefone</label><input type="text" value={editForm.telefone} onChange={e => setEditForm({...editForm, telefone: e.target.value})} className="input-field" /></div>
            <div className="sm:col-span-2"><label className="block text-xs text-gray-500 mb-1">Email</label><input type="email" value={editForm.email} onChange={e => setEditForm({...editForm, email: e.target.value})} className="input-field" /></div>
            <div className="sm:col-span-2"><label className="block text-xs text-gray-500 mb-1">Endereço completo</label><input type="text" value={editForm.endereco_completo} onChange={e => setEditForm({...editForm, endereco_completo: e.target.value})} className="input-field" /></div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-gray-500 mb-1 flex items-center gap-1"><Car className="w-3.5 h-3.5" /> Carro atribuído</label>
              <select value={editForm.car_id} onChange={e => setEditForm({...editForm, car_id: e.target.value})} className="input-field">
                <option value="">Nenhum</option>
                {availableCars.map(c => (<option key={c.id} value={c.id}>{c.marca} {c.modelo} — {c.placa} (R$ {fmt(c.valor_semanal)}/sem){c.id === driver.car_id ? ' ← atual' : ''}</option>))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-gray-500 mb-1 flex items-center gap-1"><Calendar className="w-3.5 h-3.5" /> Dia da cobrança</label>
              <select value={editForm.dia_cobranca} onChange={e => setEditForm({...editForm, dia_cobranca: e.target.value})} className="input-field">
                {DIAS_SEMANA.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
              </select>
            </div>
          </div>
          <div><label className="block text-xs text-gray-500 mb-1">Observações</label><textarea value={editForm.observacoes} onChange={e => setEditForm({...editForm, observacoes: e.target.value})} className="input-field" rows={2} /></div>
          <button onClick={handleSaveEdit} disabled={saving} className="btn-primary flex items-center gap-2">
            {saving ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Save className="w-4 h-4" />} Salvar
          </button>
        </div>
      )}

      {/* ========== PROGRESS BAR ========== */}
      <div className="card">
        <div className="flex items-center justify-between mb-2">
          <p className="text-sm font-medium text-gray-700">Progresso do Motorista</p>
          <span className="text-sm font-bold text-brand-600">{doneCount}/{adminSteps.length}</span>
        </div>
        <div className="w-full bg-gray-200 rounded-full h-2">
          <div className="bg-brand-600 h-2 rounded-full transition-all duration-700" style={{ width: `${(doneCount / adminSteps.length) * 100}%` }} />
        </div>
        <div className="flex items-center gap-3 mt-2 flex-wrap">
          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${STATUS_BADGE[driver.status]}`}>{driver.status?.replace('_', ' ')}</span>
          {driver.car_marca && <span className="text-xs text-gray-500">🚗 {driver.car_marca} {driver.car_modelo} ({driver.car_placa})</span>}
          <span className="text-xs text-gray-400">
            Cobrado: R$ {fmt(totalDevido)} | Pago: R$ {fmt(totalPagoGlobal)} | Saldo: R$ {fmt(saldoGlobal)}
            {creditoEscondido > 0.01 && (
              <span className="ml-2 text-green-700 font-medium">
                · Crédito R$ {fmt(creditoEscondido)}
              </span>
            )}
          </span>
        </div>
      </div>
      </aside>

      {/* ========== MAIN (etapas/financeiro/cobranças) ========== */}
      <div className="space-y-5 min-w-0">

      {/* ========== TOGGLE ETAPAS / FINANCEIRO ========== */}
      {isAtivo && (
        <div className="flex gap-2">
          <button
            onClick={() => setViewMode('etapas')}
            className={`flex-1 py-2.5 rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2 ${
              showEtapas ? 'bg-brand-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
            }`}
          >
            <FileText className="w-4 h-4" /> Etapas do Cadastro
          </button>
          <button
            onClick={() => setViewMode('financeiro')}
            className={`flex-1 py-2.5 rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2 ${
              !showEtapas ? 'bg-brand-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
            }`}
          >
            <Banknote className="w-4 h-4" /> Financeiro
            {saldoGlobal > 0 && <span className="bg-red-500 text-white text-xs px-1.5 py-0.5 rounded-full">R$ {fmt(saldoGlobal)}</span>}
          </button>
        </div>
      )}

      {/* ========== ETAPAS SEQUENCIAIS ========== */}
      {showEtapas && <div className="space-y-3">

      {/* --- ETAPA 1: DADOS PESSOAIS --- */}
      <StepSection step={adminSteps[0]} idx={0}>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
          <div><span className="text-gray-400 text-xs">Nome</span><p className="font-medium">{driver.nome}</p></div>
          <div><span className="text-gray-400 text-xs">CPF</span><p className="font-medium">{driver.cpf}</p></div>
          <div><span className="text-gray-400 text-xs">Telefone</span><p className="font-medium">{driver.telefone || '—'}</p></div>
          <div><span className="text-gray-400 text-xs">Email</span><p className="font-medium">{driver.email || '—'}</p></div>
          <div><span className="text-gray-400 text-xs">RG</span><p className="font-medium">{driver.rg || '—'}</p></div>
          <div><span className="text-gray-400 text-xs">Token</span><p className="font-medium font-mono text-brand-600">{driver.token_externo || '—'}</p></div>
          <div className="col-span-2 sm:col-span-3"><span className="text-gray-400 text-xs">Endereço</span><p className="font-medium">{driver.endereco_completo || '—'}</p></div>
        </div>
        {driver.interesse_marca && !driver.car_id && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-2 mt-3 text-sm">
            ⭐ Interesse: <strong>{driver.interesse_marca} {driver.interesse_modelo} {driver.interesse_ano} {driver.interesse_cor}{driver.interesse_placa ? ` (${driver.interesse_placa})` : ''}</strong>
          </div>
        )}
        {driver.car_marca && (
          <div className="mt-3 flex items-center gap-3 bg-brand-50 rounded-lg p-3">
            <Car className="w-5 h-5 text-brand-600" />
            <div className="flex-1">
              <p className="font-medium">{driver.car_marca} {driver.car_modelo}</p>
              <p className="text-xs text-gray-400">{driver.car_placa} · R$ {fmt(driver.car_valor_semanal)}/sem · Caução: R$ {fmt(driver.car_valor_caucao || 0)}</p>
            </div>
            {isAtivo && <button onClick={() => setSwapModal(true)} className="text-xs bg-amber-100 text-amber-700 px-2 py-1 rounded-lg hover:bg-amber-200 flex items-center gap-1"><ArrowRightLeft className="w-3 h-3" /> Trocar</button>}
          </div>
        )}
        <div className="flex gap-2 mt-3">
          <button onClick={() => { setEditing(!editing); if (editing) initEditForm(driver); }}
            className="btn-primary text-xs flex items-center gap-1"><Pencil className="w-3 h-3" /> Editar Dados</button>
          <button onClick={() => setDeleteConfirm(true)} className="text-xs bg-red-50 text-red-600 px-3 py-1.5 rounded-lg hover:bg-red-100 flex items-center gap-1"><Trash2 className="w-3 h-3" /> Excluir</button>
        </div>
      </StepSection>

      {/* --- ETAPA 2: DOCUMENTOS --- */}
      <StepSection step={adminSteps[1]} idx={1}>
        <input type="file" ref={docInputRef} onChange={handleDocUpload} accept="image/*,application/pdf,.doc,.docx" className="hidden" />
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mb-3">
          {DOC_TYPES.map(doc => {
            const urlField = { cnh: 'cnh_url', comprovante: 'comprovante_url', selfie: 'selfie_url', perfil_app: 'perfil_app_url', contrato: 'contrato_url' };
            const hasFile = urlField[doc.tipo] ? driver[urlField[doc.tipo]] : false;
            const latestDoc = adminDocs.find(d => d.tipo === doc.tipo);
            const isFixed = latestDoc?.fixado;
            return (
              <div key={doc.tipo} className={`rounded-lg border p-2.5 text-center ${isFixed ? 'border-amber-300 bg-amber-50' : hasFile ? 'border-green-200 bg-green-50' : 'border-gray-200 bg-gray-50'}`}>
                <p className="text-xs font-medium text-gray-700 mb-1">{doc.label}</p>
                {isFixed && <span className="text-[9px] bg-amber-200 text-amber-800 px-1.5 py-0.5 rounded-full font-medium">🔒 Fixado</span>}
                <div className="flex items-center justify-center gap-1 mt-1">
                  {hasFile && <button onClick={() => setPreviewUrl(driver[urlField[doc.tipo]])} className="text-[11px] bg-white border text-brand-600 px-1.5 py-0.5 rounded flex items-center gap-0.5"><Eye className="w-3 h-3" /> Ver</button>}
                  <button onClick={() => triggerDocUpload(doc.tipo)} disabled={uploading} className={`text-[11px] px-1.5 py-0.5 rounded flex items-center gap-0.5 ${hasFile ? 'bg-white border text-gray-500' : 'bg-brand-600 text-white'}`}><Upload className="w-3 h-3" /> {hasFile ? 'Trocar' : 'Enviar'}</button>
                  {hasFile && latestDoc && <button onClick={() => handleLockDoc(latestDoc.id, !isFixed)} className={`text-[11px] px-1.5 py-0.5 rounded flex items-center gap-0.5 ${isFixed ? 'bg-amber-200 text-amber-800' : 'bg-gray-100 text-gray-500'}`}>{isFixed ? <Unlock className="w-3 h-3" /> : <Lock className="w-3 h-3" />} {isFixed ? 'Desfixar' : 'Fixar'}</button>}
                </div>
              </div>
            );
          })}
        </div>
        {uploading && <p className="text-sm text-brand-600 animate-pulse mb-2">Enviando...</p>}

        {/* Ações de aprovação */}
        {driver.status === 'em_analise' && (
          <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-3 mt-3">
            <p className="text-sm font-medium text-yellow-800 mb-2">⚠ Aprovação de Cadastro Pendente</p>
            <div className="flex gap-3">
              <button onClick={() => setApproveModal(true)} className="btn-primary flex items-center gap-2 text-sm"><UserCheck className="w-4 h-4" /> Aprovar</button>
              <button onClick={() => setRejectModal(true)} className="btn-danger flex items-center gap-2 text-sm"><XCircle className="w-4 h-4" /> Reprovar</button>
            </div>
          </div>
        )}

        {(adminDocs.length > 0 || driver.documents?.length > 0) && (
          <details className="text-sm mt-2">
            <summary className="text-xs text-gray-400 cursor-pointer hover:text-gray-600">Histórico ({adminDocs.length || driver.documents?.length || 0} arquivos)</summary>
            <div className="mt-2 divide-y divide-gray-100 max-h-48 overflow-auto">
              {(adminDocs.length > 0 ? adminDocs : driver.documents || []).map(doc => (
                <div key={doc.id} className="flex items-center justify-between py-1.5">
                  <span className="text-xs text-gray-600 truncate">{doc.tipo.toUpperCase()} — {doc.nome_arquivo} · {fmtDate(doc.created_at)}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button onClick={() => setPreviewUrl(doc.caminho)} className="text-brand-600"><Eye className="w-3.5 h-3.5" /></button>
                    <button onClick={() => handleLockDoc(doc.id, !doc.fixado)} className={doc.fixado ? 'text-amber-600' : 'text-gray-400'}>{doc.fixado ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}</button>
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}
      </StepSection>

      {/* --- ETAPA 3: CONTRATO --- */}
      <StepSection step={adminSteps[2]} idx={2}>
        {driver.car_marca ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-sm text-gray-600">Gerar PDF do contrato com dados preenchidos</p>
              <button onClick={openContractModal} className="bg-purple-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-purple-700 flex items-center gap-2">
                <FileText className="w-4 h-4" /> Gerar Contrato
              </button>
            </div>
            {driver.contrato_url && (
              <div className={`flex items-center justify-between p-3 rounded-lg ${driver.contrato_confirmado ? 'bg-green-50 border border-green-200' : 'bg-yellow-50 border border-yellow-200'}`}>
                <div className="flex items-center gap-2">
                  {driver.contrato_confirmado ? <CheckCircle2 className="w-5 h-5 text-green-600" /> : <Clock className="w-5 h-5 text-yellow-600" />}
                  <div>
                    <p className="text-sm font-medium">{driver.contrato_confirmado ? 'Contrato Confirmado ✓' : 'Contrato enviado — aguardando confirmação'}</p>
                    <button onClick={() => setPreviewUrl(driver.contrato_url)} className="text-xs text-brand-600 flex items-center gap-1"><Eye className="w-3 h-3" /> Visualizar</button>
                  </div>
                </div>
                {!driver.contrato_confirmado && (
                  <button onClick={handleConfirmContract} className="btn-primary text-xs flex items-center gap-1"><Check className="w-3 h-3" /> Confirmar</button>
                )}
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-gray-400">Atribua um carro ao motorista na Etapa 1 para gerar o contrato.</p>
        )}
      </StepSection>

      {/* --- ETAPA 4: CAUÇÃO & ATIVAÇÃO --- */}
      <StepSection step={adminSteps[3]} idx={3}>
        {isAtivo && !driver.caucao_pago && !driver.caucao_liberada && (
          <div className="bg-red-50 border-2 border-red-300 rounded-lg p-3 mb-3">
            <div className="flex items-start gap-2">
              <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="text-sm font-bold text-red-800">⚠ Motorista ativado sem caução paga!</p>
                <p className="text-xs text-red-700 mt-1">
                  O motorista está com status <strong>{driver.status}</strong> mas a caução de
                  <strong> R$ {fmt(driver.car_valor_caucao || 0)}</strong> nunca foi confirmada nem liberada.
                  Cobre retroativamente: registre o pagamento (se já recebeu fora do app) ou libere formalmente.
                </p>
                <div className="flex flex-wrap gap-2 mt-2">
                  <button onClick={handleConfirmCaucao} className="text-xs bg-red-600 text-white px-3 py-1.5 rounded-lg hover:bg-red-700 flex items-center gap-1.5">
                    <Banknote className="w-3.5 h-3.5" /> Registrar Caução Recebida
                  </button>
                  <button onClick={handleLiberarCaucao} className="text-xs bg-white border border-red-300 text-red-700 px-3 py-1.5 rounded-lg hover:bg-red-100 flex items-center gap-1.5">
                    <Unlock className="w-3.5 h-3.5" /> Liberar Sem Caução
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
        <div className={`flex items-center justify-between p-3 rounded-lg ${isAtivo && !driver.caucao_pago && !driver.caucao_liberada ? 'bg-red-50' : 'bg-gray-50'}`}>
          <div>
            <p className="text-sm text-gray-500">Caução</p>
            <p className="text-xl font-bold">
              {driver.caucao_pago
                ? <span className="text-green-600">✓ Paga</span>
                : driver.caucao_liberada
                  ? <span className="text-amber-600">Liberada (não paga) — R$ {fmt(driver.car_valor_caucao || 0)}</span>
                  : <span className="text-red-600">Pendente — R$ {fmt(driver.car_valor_caucao || 0)}</span>}
            </p>
          </div>
          {!driver.caucao_pago && isAprovado && (
            <div className="flex items-center gap-2">
              <button onClick={handleConfirmCaucao} className="btn-primary text-sm flex items-center gap-1.5">
                <Banknote className="w-4 h-4" /> Confirmar Pagamento
              </button>
            </div>
          )}
        </div>

        {/* Botão Liberar/Revogar caução */}
        {!driver.caucao_pago && isAprovado && (
          <div className={`border rounded-lg p-3 mt-3 ${driver.caucao_liberada ? 'bg-amber-50 border-amber-200' : 'bg-blue-50 border-blue-200'}`}>
            {driver.caucao_liberada ? (
              <>
                <p className="text-sm text-amber-800 mb-1 font-medium">Caução liberada — motorista pode prosseguir sem pagamento.</p>
                <p className="text-xs text-amber-600 mb-2">O motorista ainda poderá pagar a caução depois. Você pode revogar esta liberação a qualquer momento.</p>
                <button onClick={handleLiberarCaucao} className="text-sm bg-amber-100 text-amber-700 px-3 py-1.5 rounded-lg hover:bg-amber-200 flex items-center gap-1.5">
                  <XCircle className="w-4 h-4" /> Revogar Liberação
                </button>
              </>
            ) : (
              <>
                <p className="text-sm text-blue-800 mb-1 font-medium">Motorista não pagou a caução?</p>
                <p className="text-xs text-blue-600 mb-2">Você pode liberar o carro mesmo sem o pagamento. O motorista poderá seguir para as demais etapas.</p>
                <button onClick={handleLiberarCaucao} className="text-sm bg-blue-600 text-white px-3 py-1.5 rounded-lg hover:bg-blue-700 flex items-center gap-1.5">
                  <Unlock className="w-4 h-4" /> Liberar sem Caução
                </button>
              </>
            )}
          </div>
        )}

        {isAprovado && (driver.caucao_pago || driver.caucao_liberada) && !isAtivo && (
          <div className="bg-green-50 border border-green-200 rounded-lg p-3 mt-3">
            <p className="text-sm font-medium text-green-800 mb-2">
              {driver.caucao_pago ? '✅ Caução paga!' : '✅ Caução liberada!'} Pronto para ativar.
            </p>
            <button onClick={handleActivate} className="btn-primary flex items-center gap-2"><CheckCircle2 className="w-4 h-4" /> Ativar Motorista</button>
          </div>
        )}
        {!isAprovado && <p className="text-xs text-gray-400 mt-2">Disponível após aprovação do cadastro</p>}
      </StepSection>

      {/* --- ETAPA 5: VISTORIA --- */}
      <StepSection step={adminSteps[4]} idx={4}>
        {vistoriaDocs.length > 0 ? (
          <div>
            <p className="text-sm font-medium text-gray-700 mb-2">{vistoriaDocs.length} foto(s) de vistoria</p>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
              {vistoriaDocs.map(doc => (
                <div key={doc.id} className="relative group">
                  <img src={doc.caminho} alt={doc.descricao || 'Vistoria'} className="w-full h-20 object-cover rounded-lg border cursor-pointer hover:opacity-80" onClick={() => setPreviewUrl(doc.caminho)} />
                  {doc.fixado && <span className="absolute top-1 right-1 bg-amber-500 text-white rounded-full p-0.5"><Lock className="w-2.5 h-2.5" /></span>}
                  <div className="flex items-center justify-between mt-0.5">
                    <p className="text-[9px] text-gray-500 truncate flex-1">{doc.descricao || doc.nome_arquivo}</p>
                    <button onClick={() => handleLockDoc(doc.id, !doc.fixado)} className={doc.fixado ? 'text-amber-600' : 'text-gray-400'}>{doc.fixado ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}</button>
                  </div>
                </div>
              ))}
            </div>
            {!vistoriaDocs.some(d => d.fixado) && (
              <button onClick={async () => { for (const doc of vistoriaDocs) { await driversAPI.lockDocument(id, doc.id, true); } toast.success('Todas fixadas!'); await loadData(); }}
                className="mt-2 text-xs bg-amber-100 text-amber-700 px-3 py-1.5 rounded-lg hover:bg-amber-200 flex items-center gap-1"><Lock className="w-3 h-3" /> Fixar Todas</button>
            )}
          </div>
        ) : (
          <p className="text-sm text-gray-400">Nenhuma foto de vistoria enviada pelo motorista ainda.</p>
        )}
      </StepSection>

      </div>}{/* end etapas condicionais */}

      {/* --- ETAPA 6: COBRANÇAS (aparece em ambos os modos) --- */}
      <StepSection step={adminSteps[5]} idx={5}>
        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
          <h3 className="font-semibold text-gray-800 flex items-center gap-2"><Banknote className="w-4 h-4 text-brand-600" /> Cobranças Semanais</h3>
          <div className="flex items-center gap-2">
            {driver.charges?.length > 0 && (
              <button onClick={handleRecalculateInterest} disabled={processing}
                className="text-xs bg-amber-50 text-amber-700 px-3 py-1.5 rounded-lg hover:bg-amber-100 flex items-center gap-1">
                <RefreshCw className={`w-3 h-3 ${processing ? 'animate-spin' : ''}`} /> Recalcular Juros
              </button>
            )}
            <button onClick={() => {
              setGenForm({ data_inicio: driver.data_inicio?.split('T')[0] || '', dia_cobranca: driver.dia_cobranca || 'segunda', valor_semanal: driver.car_valor_semanal || '', juros_diario: '0.5' });
              setGenChargesModal(true);
            }} className="text-xs bg-blue-50 text-blue-700 px-3 py-1.5 rounded-lg hover:bg-blue-100 flex items-center gap-1">
              <Calendar className="w-3 h-3" /> Gerar Cobranças
            </button>
            <button onClick={() => { setChargeForm({ semana_ref: new Date().toISOString().split('T')[0], valor_base: driver.car_valor_semanal || '', observacoes: '', titulo: '' }); setChargeModal(true); }}
              className="text-xs bg-brand-600 text-white px-3 py-1.5 rounded-lg hover:bg-brand-700 flex items-center gap-1">
              <Plus className="w-3 h-3" /> Avulsa
            </button>
            {driver.charges?.some(c => !c.pago) && (
              <button onClick={() => { setRegisterPayForm({ valor_pago: '', data_pagamento: new Date().toISOString().split('T')[0], observacoes: '' }); setRegisterPayModal(true); }}
                className="text-xs bg-green-600 text-white px-3 py-1.5 rounded-lg hover:bg-green-700 flex items-center gap-1">
                <DollarSign className="w-3 h-3" /> Registrar Pagamento
              </button>
            )}
          </div>
        </div>

        {driver.charges?.length > 0 ? (
          <div className="space-y-2">
            {driver.charges.map(charge => {
              const abats = charge.abatimentos_lista || [];
              const pendingAbats = abats.filter(a => !a.aprovado);
              const approvedAbats = abats.filter(a => a.aprovado);
              const acrescimos = charge.acrescimos_lista || [];
              const totalAcrescimos = acrescimos.reduce((s, a) => s + parseFloat(a.valor), 0);
              const pagManuais = charge.pagamentos_manuais || [];
              const totalPago = parseFloat(charge.valor_pago_total || charge.total_pago || 0);
              const saldoDev = parseFloat(charge.saldo_devedor || (parseFloat(charge.valor_final) - totalPago));
              const juros = parseFloat(charge.juros_acumulados || 0);
              const isParcial = !charge.pago && totalPago > 0;
              const isExpanded = !collapsedCharges.has(charge.id);

              return (
                <div key={charge.id} className={`bg-gray-50 rounded-lg p-3 border transition-all ${charge.tipo === 'caucao' ? 'border-amber-300 bg-amber-50/50' : charge.pago ? 'border-green-200' : saldoDev > 0 ? 'border-red-200' : 'border-gray-200'}`}>
                  <div className="flex items-center justify-between cursor-pointer" onClick={() => setCollapsedCharges(prev => {
                    const next = new Set(prev);
                    if (next.has(charge.id)) next.delete(charge.id); else next.add(charge.id);
                    return next;
                  })}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm font-medium">
                          {charge.tipo === 'caucao'
                            ? `🛡️ Caução`
                            : (charge.titulo || `📅 Semana ${fmtDate(charge.semana_ref)}`)}
                        </p>
                        {charge.tipo === 'caucao' && <span className="text-[10px] bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded font-bold uppercase">Caução</span>}
                        {charge.titulo && charge.tipo !== 'caucao' && <span className="text-xs text-gray-400">{fmtDate(charge.semana_ref)}</span>}
                        {charge.observacoes && <span className="text-xs text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded">{charge.observacoes}</span>}
                      </div>
                      <p className="text-xs text-gray-400 mt-0.5">
                        Base: R$ {fmt(charge.valor_base)}
                        {parseFloat(charge.abatimentos || 0) > 0 && <span className="text-purple-600"> | Abatido: R$ {fmt(charge.abatimentos)}</span>}
                        {parseFloat(charge.credito_anterior || 0) < 0 && <span className="text-green-700"> | Crédito: R$ {fmt(Math.abs(parseFloat(charge.credito_anterior)))}</span>}
                        {juros > 0 && <span className="text-red-500"> + Juros: R$ {fmt(juros)}</span>}
                        {totalAcrescimos > 0 && ` | Acrés: +R$ ${fmt(totalAcrescimos)}`}
                        {totalPago > 0 && <span className="text-green-600"> | Pago: R$ {fmt(totalPago)}</span>}
                      </p>
                    </div>
                    <div className="text-right flex items-center gap-3">
                      <div>
                        <p className="font-bold text-sm">R$ {fmt(charge.valor_final)}</p>
                        <span className={`text-xs font-medium ${charge.pago ? 'text-green-600' : isParcial ? 'text-yellow-600' : 'text-red-600'}`}>
                          {charge.pago ? '✓ Pago' : isParcial ? `◐ Falta R$ ${fmt(saldoDev)}` : `● R$ ${fmt(saldoDev)}`}
                        </span>
                      </div>
                      {isExpanded ? <ChevronUp className="w-4 h-4 text-gray-400" /> : <ChevronDown className="w-4 h-4 text-gray-400" />}
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          const atual = String(charge.semana_ref || '').slice(0, 10).split('-').reverse().join('/');
                          const nova = window.prompt('Novo vencimento (DD/MM/AAAA):', atual);
                          if (!nova || nova === atual) return;
                          const m = nova.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
                          if (!m) return toast.error('Use o formato DD/MM/AAAA');
                          try {
                            await driversAPI.updateChargeDate(id, charge.id, `${m[3]}-${m[2]}-${m[1]}`);
                            toast.success(`Vencimento alterado para ${nova}`);
                            await loadData();
                          } catch (err) { toast.error(err.response?.data?.error || 'Erro ao alterar vencimento'); }
                        }}
                        className="p-1 hover:bg-blue-100 rounded text-blue-400 hover:text-blue-600 transition-colors text-sm"
                        title="Alterar vencimento"
                      >
                        📅
                      </button>
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (!confirm(`Excluir cobrança de ${fmtDate(charge.semana_ref)} — R$ ${fmt(charge.valor_final)}?`)) return;
                          try {
                            await driversAPI.deleteCharge(id, charge.id);
                            toast.success('Cobrança excluída');
                            await loadData();
                          } catch (err) { toast.error(err.response?.data?.error || 'Erro ao excluir'); }
                        }}
                        className="p-1 hover:bg-red-100 rounded text-red-400 hover:text-red-600 transition-colors"
                        title="Excluir cobrança"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {/* Expanded details */}
                  {isExpanded && (
                    <div className="mt-3 pt-3 border-t border-gray-200 space-y-3">
                      {/* Todos os pagamentos (dinheiro + abatimento aprovado) */}
                      {(() => {
                        const mpPags = (charge.pagamentos_mp || []).filter(p => typeof p === 'object');
                        const manPags = pagManuais;
                        const temPagamentos = mpPags.length > 0 || manPags.length > 0 || approvedAbats.length > 0;
                        if (!temPagamentos) return null;
                        return (
                          <div>
                            <p className="text-xs font-medium text-green-700 mb-1">💰 Pagamentos:</p>
                            {mpPags.map((p, i) => (
                              <div key={`mp-${p.id || i}`} className="flex items-center justify-between bg-green-50 rounded px-2 py-1 mb-0.5">
                                <span className="text-xs">
                                  {fmtDate(p.data_pagamento || p.created_at)} — <strong>R$ {fmt(p.valor)}</strong>
                                  {' · '}<span className="text-green-600 font-medium">{p.metodo === 'pix' ? 'Pix' : p.metodo === 'cartao' ? `Cartão ${p.parcelas > 1 ? p.parcelas + 'x' : ''}` : p.metodo}</span>
                                  {' · '}<span className={p.status === 'pago' ? 'text-green-600' : p.status === 'pendente' ? 'text-yellow-600' : 'text-gray-400'}>{p.status === 'pago' ? '✓' : p.status === 'pendente' ? '⏳' : p.status}</span>
                                </span>
                              </div>
                            ))}
                            {manPags.map((p, i) => (
                              <div key={`man-${p.id || i}`} className="flex items-center justify-between bg-blue-50 rounded px-2 py-1 mb-0.5">
                                <span className="text-xs">
                                  {fmtDate(p.data_pagamento)} — <strong>R$ {fmt(p.valor_pago)}</strong>
                                  {' · '}<span className="text-blue-600 font-medium">Registrado</span>
                                  {p.observacoes ? ` · ${p.observacoes}` : ''}
                                </span>
                              </div>
                            ))}
                            {approvedAbats.map((a) => (
                              <div key={`abat-${a.id}`} className="flex items-center justify-between bg-purple-50 rounded px-2 py-1 mb-0.5">
                                <span className="text-xs">
                                  {fmtDate(a.created_at)} — <strong>R$ {fmt(a.valor)}</strong>
                                  {' · '}<span className="text-purple-600 font-medium">Abatimento</span>
                                  {a.descricao ? ` · ${a.descricao}` : ''}
                                  {' · '}<span className="text-green-600">✓</span>
                                </span>
                                <button
                                  onClick={() => handleDeleteAbatimento(a)}
                                  className="text-xs text-red-500 hover:text-red-700 hover:bg-red-100 rounded px-1"
                                  title="Apagar (reverte o abatimento)"
                                >
                                  ✕
                                </button>
                              </div>
                            ))}
                          </div>
                        );
                      })()}

                      {/* Acréscimos */}
                      {acrescimos.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-red-700">Acréscimos:</p>
                          {acrescimos.map(acr => (
                            <div key={acr.id} className="flex items-center justify-between bg-red-50 rounded px-2 py-1">
                              <span className="text-xs">{acr.descricao} — <strong>+R$ {fmt(acr.valor)}</strong></span>
                              {!charge.pago && <button onClick={() => handleRemoveAcrescimo(acr.id)} className="text-xs text-red-500 px-1">✕</button>}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Abatimentos pendentes de aprovação */}
                      {pendingAbats.length > 0 && (
                        <div>
                          <p className="text-xs font-medium text-yellow-700">Abatimentos pendentes:</p>
                          {pendingAbats.map(abat => (
                            <div key={abat.id} className="flex items-center justify-between bg-yellow-50 rounded px-2 py-1">
                              <span className="text-xs">{abat.descricao || 'S/ desc'} — R$ {fmt(abat.valor)}</span>
                              <div className="flex items-center gap-1">
                                <button onClick={() => handleApproveAbatimento(abat.id)} className="text-xs bg-green-600 text-white px-2 py-0.5 rounded">Aprovar</button>
                                <button
                                  onClick={() => handleDeleteAbatimento(abat)}
                                  className="text-xs text-red-500 hover:text-red-700 hover:bg-red-100 rounded px-1"
                                  title="Recusar / apagar"
                                >
                                  ✕
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Action buttons */}
                      <div className="flex flex-wrap gap-2">
                        <button onClick={() => openPaymentEntry(charge)}
                          className="text-xs bg-green-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1 hover:bg-green-700">
                          <DollarSign className="w-3 h-3" /> Registrar Pagamento
                        </button>
                        <button
                          onClick={() => { setManutModal(charge); setManutForm({ descricao: '', valor: '', nota: null }); }}
                          className="text-xs bg-purple-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1 hover:bg-purple-700"
                          title="Lançar manutenção que o motorista adiantou (troca de óleo, etc.) — abate direto da cobrança">
                          <Receipt className="w-3 h-3" /> Manutenção
                        </button>
                        <button
                          onClick={handleReconciliar}
                          className="text-xs bg-blue-50 text-blue-700 border border-blue-200 px-3 py-1.5 rounded-lg flex items-center gap-1 hover:bg-blue-100"
                          title="Recalcula valor_final de todas cobranças deste motorista, respeitando multa diferida, e propaga sobrepagamento como crédito na próxima semana">
                          <RefreshCw className="w-3 h-3" /> Reconciliar
                        </button>
                        {!charge.pago && (
                          <button onClick={() => { setAcrescimoChargeId(charge.id); setAcrescimoForm({ descricao: '', valor: '' }); }}
                            className="text-xs bg-red-50 text-red-600 px-3 py-1.5 rounded-lg flex items-center gap-1 hover:bg-red-100">
                            <Plus className="w-3 h-3" /> Acréscimo
                          </button>
                        )}
                      </div>

                      {/* Inline add acréscimo */}
                      {acrescimoChargeId === charge.id && (
                        <div className="bg-white rounded-lg p-2 border space-y-2">
                          <select value={acrescimoForm.descricao} onChange={e => setAcrescimoForm({...acrescimoForm, descricao: e.target.value})} className="input-field text-xs py-1.5">
                            <option value="">Tipo...</option>
                            <option>Multa de trânsito</option><option>Danos ao veículo</option>
                            <option>Guincho / Reboque</option><option>Manutenção</option>
                            <option>Seguro</option><option>Outro</option>
                          </select>
                          {acrescimoForm.descricao === 'Outro' && <input type="text" placeholder="Descreva..." onChange={e => setAcrescimoForm({...acrescimoForm, descricao: e.target.value})} className="input-field text-xs py-1.5" />}
                          <input type="number" step="0.01" placeholder="Valor R$" value={acrescimoForm.valor} onChange={e => setAcrescimoForm({...acrescimoForm, valor: e.target.value})} className="input-field text-xs py-1.5" />
                          <div className="flex gap-2">
                            <button onClick={handleAddAcrescimo} className="text-xs bg-red-600 text-white px-3 py-1 rounded flex-1">Adicionar</button>
                            <button onClick={() => setAcrescimoChargeId(null)} className="text-xs bg-gray-200 px-3 py-1 rounded">Cancelar</button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : <p className="text-sm text-gray-400">Nenhuma cobrança registrada. Use "Gerar Cobranças" para criar retroativamente.</p>}

        {/* Rescisão */}
        {(driver.status === 'ativo' || driver.status === 'inadimplente') && (
          <div className="border border-red-200 rounded-lg p-3 mt-3 bg-red-50/30">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-medium text-gray-800">Rescisão e Acerto Final</p>
                <p className="text-xs text-gray-500">Gera relatório de retenção do caução.</p>
              </div>
              <button onClick={() => setSettlementModal(true)} className="bg-red-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-2 hover:bg-red-700 text-xs">
                <AlertCircle className="w-3 h-3" /> Iniciar Rescisão
              </button>
            </div>
          </div>
        )}
      </StepSection>

      {/* Edit form modal-like */}
      {editing && (
        <div className="card border-2 border-brand-200 space-y-4">
          <h3 className="font-semibold text-gray-800 flex items-center gap-2"><User className="w-4 h-4 text-brand-600" /> Editar Dados</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div><label className="block text-xs text-gray-500 mb-1">Nome *</label><input type="text" value={editForm.nome} onChange={e => setEditForm({...editForm, nome: e.target.value})} className="input-field" /></div>
            <div><label className="block text-xs text-gray-500 mb-1">CPF *</label><input type="text" value={editForm.cpf} onChange={e => setEditForm({...editForm, cpf: e.target.value})} className="input-field" /></div>
            <div><label className="block text-xs text-gray-500 mb-1">RG</label><input type="text" value={editForm.rg} onChange={e => setEditForm({...editForm, rg: e.target.value})} className="input-field" placeholder="0000000 SSP/SC" /></div>
            <div><label className="block text-xs text-gray-500 mb-1">Telefone</label><input type="text" value={editForm.telefone} onChange={e => setEditForm({...editForm, telefone: e.target.value})} className="input-field" /></div>
            <div className="sm:col-span-2"><label className="block text-xs text-gray-500 mb-1">Email</label><input type="email" value={editForm.email} onChange={e => setEditForm({...editForm, email: e.target.value})} className="input-field" /></div>
            <div className="sm:col-span-2"><label className="block text-xs text-gray-500 mb-1">Endereço completo</label><input type="text" value={editForm.endereco_completo} onChange={e => setEditForm({...editForm, endereco_completo: e.target.value})} className="input-field" /></div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div><label className="block text-xs text-gray-500 mb-1"><Car className="w-3.5 h-3.5 inline" /> Carro</label>
              <select value={editForm.car_id} onChange={e => setEditForm({...editForm, car_id: e.target.value})} className="input-field"><option value="">Nenhum</option>
                {availableCars.map(c => (<option key={c.id} value={c.id}>{c.marca} {c.modelo} — {c.placa} (R$ {fmt(c.valor_semanal)}/sem){c.id === driver.car_id ? ' ← atual' : ''}</option>))}
              </select></div>
            <div><label className="block text-xs text-gray-500 mb-1"><Calendar className="w-3.5 h-3.5 inline" /> Dia cobrança</label>
              <select value={editForm.dia_cobranca} onChange={e => setEditForm({...editForm, dia_cobranca: e.target.value})} className="input-field">{DIAS_SEMANA.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}</select></div>
          </div>
          <div><label className="block text-xs text-gray-500 mb-1">Observações</label><textarea value={editForm.observacoes} onChange={e => setEditForm({...editForm, observacoes: e.target.value})} className="input-field" rows={2} /></div>
          <div className="flex gap-2">
            <button onClick={handleSaveEdit} disabled={saving} className="btn-primary flex items-center gap-2">{saving ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Save className="w-4 h-4" />} Salvar</button>
            <button onClick={() => { setEditing(false); initEditForm(driver); }} className="btn-secondary">Cancelar</button>
          </div>
        </div>
      )}

      {/* =============== MODAIS =============== */}

      {/* Preview doc */}
      {previewUrl && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => setPreviewUrl(null)}>
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between p-3 border-b"><span className="text-sm font-medium">Documento</span><button onClick={() => setPreviewUrl(null)}><X className="w-5 h-5" /></button></div>
            <div className="p-2">
              {previewUrl.toLowerCase().endsWith('.pdf') || previewUrl.toLowerCase().includes('.pdf') ? (
                <div className="p-8 text-center space-y-3">
                  <FileText className="w-12 h-12 text-red-500 mx-auto" />
                  <p className="text-gray-700 font-medium">Arquivo PDF</p>
                  <a href={previewUrl} download target="_blank" rel="noreferrer"
                    className="inline-flex items-center gap-2 bg-brand-600 text-white px-4 py-2 rounded-lg hover:bg-brand-700">
                    <Download className="w-4 h-4" /> Baixar PDF
                  </a>
                </div>
              ) : (
                <img src={previewUrl} alt="Doc" className="w-full rounded" onError={e => { e.target.onerror=null; e.target.parentNode.innerHTML='<div class="p-8 text-center text-gray-400"><p>Não foi possível exibir. <a href="'+previewUrl+'" target="_blank" class="text-brand-600 underline">Abrir em nova aba</a></p></div>'; }} />
              )}
            </div>
          </div>
        </div>
      )}

      {/* Modal Aprovar */}
      {approveModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setApproveModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-4">Aprovar Motorista</h3>
            {driver.interesse_marca && (
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-2 mb-3 text-sm">
                ⭐ Interesse: <strong>{driver.interesse_marca} {driver.interesse_modelo} {driver.interesse_ano} {driver.interesse_cor}{driver.interesse_placa ? ` (${driver.interesse_placa})` : ''}</strong>
              </div>
            )}
            <label className="block text-sm mb-1">Atribuir carro:</label>
            <select value={selectedCar} onChange={e => setSelectedCar(e.target.value)} className="input-field mb-4">
              <option value="">Nenhum (atribuir depois)</option>
              {availableCars.map(c => <option key={c.id} value={c.id}>{c.marca} {c.modelo} ({c.placa}) — R$ {fmt(c.valor_semanal)}/sem</option>)}
            </select>
            <div className="flex gap-3">
              <button onClick={() => setApproveModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleApprove} disabled={processing} className="btn-primary flex-1">Aprovar</button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Reprovar */}
      {rejectModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setRejectModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-4">Reprovar Motorista</h3>
            <textarea value={rejectReason} onChange={e => setRejectReason(e.target.value)} className="input-field mb-4" rows={3} placeholder="Motivo da reprovação" />
            <div className="flex gap-3">
              <button onClick={() => setRejectModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleReject} disabled={processing} className="btn-danger flex-1">Reprovar</button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Nova Cobrança Avulsa */}
      {chargeModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setChargeModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-4">Nova Cobrança Avulsa</h3>
            <div className="space-y-3">
              <div><label className="block text-sm mb-1">Título</label><input type="text" value={chargeForm.titulo} onChange={e => setChargeForm({...chargeForm, titulo: e.target.value})} className="input-field" placeholder="Ex: Multa, Reparo, Semanal..." /></div>
              <div><label className="block text-sm mb-1">Data de referência *</label><input type="date" value={chargeForm.semana_ref} onChange={e => setChargeForm({...chargeForm, semana_ref: e.target.value})} className="input-field" /></div>
              <div><label className="block text-sm mb-1">Valor (R$) *</label><input type="number" step="0.01" value={chargeForm.valor_base} onChange={e => setChargeForm({...chargeForm, valor_base: e.target.value})} className="input-field" /></div>
              <div><label className="block text-sm mb-1">Observações</label><textarea value={chargeForm.observacoes} onChange={e => setChargeForm({...chargeForm, observacoes: e.target.value})} className="input-field" rows={2} /></div>
            </div>
            <div className="flex gap-3 mt-4">
              <button onClick={() => setChargeModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleCreateCharge} disabled={processing} className="btn-primary flex-1">Criar</button>
            </div>
          </div>
        </div>
      )}

      {/* ========== Modal Registrar Pagamento Global ========== */}
      {registerPayModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setRegisterPayModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-gray-800 mb-1">Registrar Pagamento</h3>
            <p className="text-xs text-gray-500 mb-4">O valor será distribuído automaticamente pelas cobranças em aberto, da mais antiga para a mais nova.</p>

            <div className="space-y-3">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Valor recebido (R$) *</label>
                <input type="number" step="0.01" min="0.01" value={registerPayForm.valor_pago}
                  onChange={e => setRegisterPayForm({ ...registerPayForm, valor_pago: e.target.value })}
                  className="input-field text-lg font-bold" placeholder="0,00" autoFocus />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Data do pagamento *</label>
                <input type="date" value={registerPayForm.data_pagamento}
                  onChange={e => setRegisterPayForm({ ...registerPayForm, data_pagamento: e.target.value })}
                  className="input-field" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Observações</label>
                <input type="text" value={registerPayForm.observacoes}
                  onChange={e => setRegisterPayForm({ ...registerPayForm, observacoes: e.target.value })}
                  className="input-field" placeholder="Ex: Pix, dinheiro, transferência..." />
              </div>

              {registerPayForm.valor_pago > 0 && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-700">
                  <p className="font-medium">Débitos em aberto (ordem de abatimento):</p>
                  <div className="mt-1 space-y-0.5">
                    {(() => {
                      let rest = parseFloat(registerPayForm.valor_pago) || 0;
                      return (driver.charges || []).filter(c => !c.pago).sort((a, b) => new Date(a.semana_ref) - new Date(b.semana_ref)).map(c => {
                        const saldo = parseFloat(c.saldo_devedor || (parseFloat(c.valor_final) - parseFloat(c.valor_pago_total || c.total_pago || 0)));
                        if (saldo <= 0.01) return null;
                        const abater = Math.min(rest, saldo);
                        rest -= abater;
                        return (
                          <div key={c.id} className="flex justify-between">
                            <span>{fmtDate(c.semana_ref)} — R$ {fmt(saldo)}</span>
                            {abater > 0 ? <span className="text-green-600 font-medium">-R$ {fmt(abater)}{abater >= saldo - 0.01 ? ' (quita)' : ''}</span> : <span className="text-gray-400">—</span>}
                          </div>
                        );
                      });
                    })()}
                  </div>
                </div>
              )}

              <button
                onClick={async () => {
                  if (!registerPayForm.valor_pago || !registerPayForm.data_pagamento) return toast.warning('Preencha valor e data');
                  setRegisteringPay(true);
                  try {
                    const res = await driversAPI.registerPayment(id, registerPayForm);
                    toast.success(res.data.message);
                    if (res.data.sobra > 0) toast.info(`Sobra de R$ ${res.data.sobra.toFixed(2).replace('.', ',')} (todas as cobranças quitadas)`);
                    setRegisterPayModal(false);
                    await loadData();
                  } catch (err) { toast.error(err.response?.data?.error || 'Erro'); }
                  finally { setRegisteringPay(false); }
                }}
                disabled={registeringPay || !registerPayForm.valor_pago || !registerPayForm.data_pagamento}
                className="btn-primary w-full py-3 flex items-center justify-center gap-2"
              >
                {registeringPay ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <DollarSign className="w-4 h-4" />}
                Confirmar Pagamento
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========== Modal Gerar Cobranças Retroativas ========== */}
      {genChargesModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setGenChargesModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-2 flex items-center gap-2"><Calendar className="w-5 h-5 text-blue-600" /> Gerar Cobranças Retroativas</h3>
            <p className="text-sm text-gray-500 mb-4">Gera todas as cobranças desde a data de início até hoje, com a primeira semana proporcional.</p>
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-medium mb-1">Data de início do contrato *</label>
                <input type="date" value={genForm.data_inicio} onChange={e => setGenForm({...genForm, data_inicio: e.target.value})} className="input-field" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Dia de vencimento semanal *</label>
                <select value={genForm.dia_cobranca} onChange={e => setGenForm({...genForm, dia_cobranca: e.target.value})} className="input-field">
                  {DIAS_SEMANA.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Valor semanal (R$) *</label>
                <input type="number" step="0.01" value={genForm.valor_semanal} onChange={e => setGenForm({...genForm, valor_semanal: e.target.value})} className="input-field" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Juros diário (%)</label>
                <input type="number" step="0.01" value={genForm.juros_diario} onChange={e => setGenForm({...genForm, juros_diario: e.target.value})} className="input-field" placeholder="0.5" />
                <p className="text-xs text-gray-400 mt-1">Padrão: 0,5% ao dia sobre saldo devedor</p>
              </div>
            </div>
            <div className="bg-blue-50 rounded-lg p-3 text-xs text-blue-700 mt-3">
              A primeira semana será <strong>proporcional</strong> (dias entre início e o primeiro vencimento). Cobranças já existentes não serão duplicadas.
            </div>
            <div className="flex gap-3 mt-4">
              <button onClick={() => setGenChargesModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleGenerateCharges} disabled={processing} className="btn-primary flex-1 flex items-center justify-center gap-2">
                {processing ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Calendar className="w-4 h-4" />}
                Gerar Cobranças
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========== Modal Registrar Pagamento ========== */}
      {paymentEntryModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setPaymentEntryModal(null)}>
          <div className="bg-white rounded-2xl w-full max-w-lg p-6 max-h-[90vh] overflow-auto" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-2 flex items-center gap-2"><DollarSign className="w-5 h-5 text-green-600" /> Registrar Pagamento</h3>
            <div className="bg-gray-50 rounded-lg p-3 mb-4 text-sm">
              <div className="flex justify-between"><span>Semana:</span><strong>{fmtDate(paymentEntryModal.semana_ref)}</strong></div>
              <div className="flex justify-between"><span>Valor cobrado:</span><strong>R$ {fmt(paymentEntryModal.valor_final)}</strong></div>
              <div className="flex justify-between"><span>Já pago:</span><strong className="text-green-600">R$ {fmt(paymentEntryModal.valor_pago_total || paymentEntryModal.total_pago || 0)}</strong></div>
              <div className="flex justify-between border-t pt-1 mt-1">
                <span className="font-medium">Saldo devedor:</span>
                <strong className="text-red-600">R$ {fmt(paymentEntryModal.saldo_devedor || (parseFloat(paymentEntryModal.valor_final) - parseFloat(paymentEntryModal.valor_pago_total || paymentEntryModal.total_pago || 0)))}</strong>
              </div>
            </div>

            {/* Pagamentos já registrados */}
            {loadingEntries ? (
              <div className="text-center py-2"><div className="w-5 h-5 border-2 border-gray-300 border-t-brand-600 rounded-full animate-spin mx-auto" /></div>
            ) : paymentEntries.length > 0 && (
              <div className="mb-4">
                <p className="text-xs font-semibold text-gray-500 mb-1 uppercase">Pagamentos desta semana</p>
                <div className="space-y-1">
                  {paymentEntries.map(pe => (
                    <div key={pe.id} className="flex items-center justify-between bg-green-50 rounded-lg px-3 py-2">
                      <div>
                        <p className="text-sm font-medium text-green-800">R$ {fmt(pe.valor_pago)}</p>
                        <p className="text-xs text-green-600">{fmtDate(pe.data_pagamento)}{pe.observacoes ? ` · ${pe.observacoes}` : ''}</p>
                      </div>
                      <button onClick={() => handleDeletePaymentEntry(pe.id)} className="text-red-400 hover:text-red-600 p-1"><Trash2 className="w-3.5 h-3.5" /></button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Novo pagamento */}
            <div className="border-t pt-4 space-y-3">
              <p className="text-sm font-semibold text-gray-700">Adicionar pagamento</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Valor pago (R$) *</label>
                  <input type="number" step="0.01" value={paymentForm.valor_pago} onChange={e => setPaymentForm({...paymentForm, valor_pago: e.target.value})} className="input-field" placeholder="350.00" />
                </div>
                <div>
                  <label className="block text-xs text-gray-500 mb-1">Data do pagamento *</label>
                  <input type="date" value={paymentForm.data_pagamento} onChange={e => setPaymentForm({...paymentForm, data_pagamento: e.target.value})} className="input-field" />
                </div>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Observações</label>
                <input type="text" value={paymentForm.observacoes} onChange={e => setPaymentForm({...paymentForm, observacoes: e.target.value})} className="input-field" placeholder="Ex: PIX parcial, dinheiro..." />
              </div>
              <div className="bg-amber-50 rounded-lg p-2 text-xs text-amber-700">
                💡 Pode registrar múltiplos pagamentos na mesma semana (parcelas). Se o total pago for menor que o cobrado, o saldo devedor acumulará juros na próxima semana.
              </div>
            </div>

            <div className="flex gap-3 mt-4">
              <button onClick={() => setPaymentEntryModal(null)} className="btn-secondary flex-1">Fechar</button>
              <button onClick={handleAddPaymentEntry} disabled={processing || !paymentForm.valor_pago}
                className="bg-green-600 hover:bg-green-700 disabled:bg-gray-300 text-white flex-1 py-2.5 rounded-lg font-medium flex items-center justify-center gap-2">
                {processing ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <DollarSign className="w-4 h-4" />}
                Registrar Pagamento
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========== Modal Trocar Carro ========== */}
      {swapModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setSwapModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-2 flex items-center gap-2"><ArrowRightLeft className="w-5 h-5 text-amber-600" /> Trocar Carro do Motorista</h3>
            <div className="bg-gray-50 rounded-lg p-3 mb-4 text-sm">
              <p><strong>Motorista:</strong> {driver.nome}</p>
              <p><strong>Carro atual:</strong> {driver.car_marca} {driver.car_modelo} ({driver.car_placa})</p>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-medium mb-1">Novo carro *</label>
                <select value={swapCarId} onChange={e => setSwapCarId(e.target.value)} className="input-field">
                  <option value="">Selecione...</option>
                  {swapAvailableCars.map(c => (
                    <option key={c.id} value={c.id}>{c.marca} {c.modelo} ({c.placa}) — R$ {fmt(c.valor_semanal)}/sem</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Motivo da troca</label>
                <textarea value={swapMotivo} onChange={e => setSwapMotivo(e.target.value)} className="input-field" rows={2} placeholder="Ex: Manutenção, upgrade, pedido do motorista..." />
              </div>
            </div>
            <div className="bg-amber-50 rounded-lg p-2 text-xs text-amber-700 mt-3">
              ⚠️ A troca libera o carro antigo e atribui o novo. Será necessário gerar um <strong>novo contrato</strong> para o motorista assinar.
            </div>
            <div className="flex gap-3 mt-4">
              <button onClick={() => setSwapModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleSwapCar} disabled={processing || !swapCarId}
                className="bg-amber-600 hover:bg-amber-700 disabled:bg-gray-300 text-white flex-1 py-2.5 rounded-lg font-medium flex items-center justify-center gap-2">
                {processing ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <ArrowRightLeft className="w-4 h-4" />}
                Confirmar Troca
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Rescisão */}
      {settlementModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setSettlementModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-md p-6 max-h-[90vh] overflow-auto" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-4 text-red-700">Rescisão e Acerto Final</h3>
            <div className="space-y-3">
              {[{ k: 'debitos_pendentes', l: 'Débitos pendentes' }, { k: 'multas_acumuladas', l: 'Multas acumuladas' }, { k: 'danos', l: 'Danos' }, { k: 'outros_descontos', l: 'Outros descontos' }].map(f => (
                <div key={f.k}><label className="block text-sm mb-1">{f.l} (R$)</label><input type="number" step="0.01" value={settlementForm[f.k]} onChange={e => setSettlementForm({...settlementForm, [f.k]: e.target.value})} className="input-field" /></div>
              ))}
              <div><label className="block text-sm mb-1">Observações</label><textarea value={settlementForm.observacoes} onChange={e => setSettlementForm({...settlementForm, observacoes: e.target.value})} className="input-field" rows={2} /></div>
            </div>
            <div className="flex gap-3 mt-4">
              <button onClick={() => setSettlementModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleSettlement} disabled={processing} className="btn-danger flex-1">Processar Rescisão</button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Gerar Contrato */}
      {contractModal && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setContractModal(false)}>
          <div className="bg-white rounded-2xl w-full max-w-lg p-6 max-h-[90vh] overflow-auto" onClick={e => e.stopPropagation()}>
            <h3 className="font-semibold text-lg mb-4 flex items-center gap-2"><FileText className="w-5 h-5 text-purple-600" /> Gerar Contrato de Locação</h3>
            <div className="bg-gray-50 rounded-lg p-3 mb-4 text-sm space-y-1">
              <p><strong>Motorista:</strong> {driver.nome} — CPF: {driver.cpf}</p>
              <p><strong>Veículo:</strong> {driver.car_marca} {driver.car_modelo} — {driver.car_placa}</p>
              <p><strong>Valor semanal:</strong> R$ {fmt(driver.car_valor_semanal)} | <strong>Caução:</strong> R$ {fmt(driver.car_valor_caucao || 0)}</p>
            </div>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div><label className="block text-xs text-gray-500 mb-1">Data do contrato</label><input type="text" value={contractForm.data_contrato} onChange={e => setContractForm({...contractForm, data_contrato: e.target.value})} className="input-field" /></div>
              </div>
              <div><label className="block text-xs text-gray-500 mb-1">Endereço completo do locatário</label><input type="text" value={contractForm.locatario_endereco} onChange={e => setContractForm({...contractForm, locatario_endereco: e.target.value})} className="input-field" /></div>
              <div className="bg-green-50 border border-green-200 rounded-lg p-3 text-xs text-green-700 space-y-1">
                <p>✅ Valores por extenso gerados <strong>automaticamente</strong></p>
                <p>✅ Dados do <strong>LOCADOR</strong> vêm das Configurações</p>
                <p>📧 Contrato será enviado por <strong>email</strong> ao motorista</p>
                <p>📱 Link do <strong>WhatsApp</strong> com instruções será aberto</p>
              </div>
            </div>
            <div className="flex gap-3 mt-4">
              <button onClick={() => setContractModal(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleGenerateContract} disabled={generatingContract}
                className="bg-purple-600 hover:bg-purple-700 disabled:bg-gray-300 text-white flex-1 py-2.5 rounded-lg font-medium flex items-center justify-center gap-2">
                {generatingContract ? <><div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> Gerando...</> : <><Download className="w-4 h-4" /> Gerar PDF</>}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal Delete */}
      {deleteConfirm && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setDeleteConfirm(false)}>
          <div className="bg-white rounded-2xl w-full max-w-sm p-6" onClick={e => e.stopPropagation()}>
            <div className="text-center">
              <div className="w-14 h-14 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4"><Trash2 className="w-7 h-7 text-red-600" /></div>
              <h3 className="font-semibold text-lg text-gray-800 mb-2">Excluir motorista?</h3>
              <p className="text-sm text-gray-500 mb-1"><strong>{driver.nome}</strong></p>
              <p className="text-xs text-red-500 mb-4">Todos os dados serão removidos permanentemente.</p>
            </div>
            <div className="flex gap-3">
              <button onClick={() => setDeleteConfirm(false)} className="btn-secondary flex-1">Cancelar</button>
              <button onClick={handleDeleteDriver} disabled={processing} className="btn-danger flex-1 flex items-center justify-center gap-2">
                {processing ? <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> : <Trash2 className="w-4 h-4" />} Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal — Lançar Manutenção (admin adianta abatimento aprovado) */}
      {manutModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl p-5 max-w-md w-full space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold flex items-center gap-2">
                <Receipt className="w-4 h-4 text-purple-600" /> Lançar Manutenção
              </h3>
              <button onClick={() => setManutModal(null)} className="text-gray-400 hover:text-gray-600">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-gray-500">
              Cobrança: <strong>{fmtDate(manutModal.semana_ref)}</strong> · Valor atual R$ {fmt(manutModal.valor_final)}
            </p>
            <div>
              <label className="text-xs font-medium text-gray-600">Descrição *</label>
              <input
                type="text"
                value={manutForm.descricao}
                onChange={(e) => setManutForm({ ...manutForm, descricao: e.target.value })}
                placeholder="Ex.: Troca de óleo e bujão"
                className="input-field text-sm mt-1"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600">Valor (R$) *</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={manutForm.valor}
                onChange={(e) => setManutForm({ ...manutForm, valor: e.target.value })}
                placeholder="0,00"
                className="input-field text-sm mt-1"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600">Nota fiscal (opcional)</label>
              <input
                type="file"
                accept="image/*,application/pdf"
                onChange={(e) => setManutForm({ ...manutForm, nota: e.target.files?.[0] || null })}
                className="input-field text-xs mt-1"
              />
            </div>
            <p className="text-[11px] text-gray-500 leading-tight">
              A manutenção será lançada como abatimento aprovado. Se o motorista já
              tiver pago a semana, o valor vira crédito na próxima cobrança.
            </p>
            <div className="flex gap-2 pt-1">
              <button onClick={() => setManutModal(null)} className="btn-secondary flex-1 text-sm">
                Cancelar
              </button>
              <button
                onClick={handleAddManutencao}
                disabled={manutSaving}
                className="flex-1 bg-purple-600 hover:bg-purple-700 text-white rounded-lg py-2 text-sm font-medium flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {manutSaving ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Check className="w-4 h-4" />
                )}
                Lançar
              </button>
            </div>
          </div>
        </div>
      )}
      </div>{/* fim MAIN */}
    </div>
  );
}
