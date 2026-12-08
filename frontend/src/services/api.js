import axios from 'axios';

const API_URL = import.meta.env.VITE_API_URL || '';

const api = axios.create({
  baseURL: `${API_URL}/api`,
  timeout: 30000,
});

// Interceptor - adiciona token em todas as requests
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('implocadora_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Interceptor - trata 401 (token expirado).
// Exceções: rotas de auth (magic link consume retorna 401 quando token
// inválido/expirado/usado — quem trata é a página /admin/magic).
const SKIP_401_REDIRECT_URLS = ['/auth/magic-link/', '/auth/login', '/auth/token-login'];
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      const reqUrl = error.config?.url || '';
      const skipRedirect = SKIP_401_REDIRECT_URLS.some(p => reqUrl.includes(p));
      if (!skipRedirect) {
        localStorage.removeItem('implocadora_token');
        localStorage.removeItem('implocadora_user');
        window.location.href = '/login';
      }
    }
    return Promise.reject(error);
  }
);

export default api;

// ========== AUTH ==========
export const authAPI = {
  login: (data) => api.post('/auth/login', data),
  tokenLogin: (token) => api.post('/auth/token-login', { token }),
  register: (data) => api.post('/auth/register', data),
  me: () => api.get('/auth/me'),
  // Magic link admin (login admin sem senha — auditoria 2026-05-25)
  magicLinkRequest: (email) => api.post('/auth/magic-link/request', { email }),
  magicLinkConsume: (token) => api.get('/auth/magic-link/consume', { params: { token } }),
};

// ========== CARS ==========
export const carsAPI = {
  list: () => api.get('/cars'),
  listAll: () => api.get('/cars/all'),
  get: (id) => api.get(`/cars/${id}`),
  create: (formData) => api.post('/cars', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  update: (id, formData) => api.put(`/cars/${id}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  addPhoto: (id, formData) => api.post(`/cars/${id}/photos`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  removePhoto: (id, url) => api.delete(`/cars/${id}/photos`, { data: { url } }),
  delete: (id) => api.delete(`/cars/${id}`),
  // Manutenção
  getMaintenance: (id) => api.get(`/cars/${id}/maintenance`),
  addMaintenance: (id, formData) => api.post(`/cars/${id}/maintenance`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  updateMaintenance: (id, mid, formData) => api.put(`/cars/${id}/maintenance/${mid}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  deleteMaintenance: (id, mid) => api.delete(`/cars/${id}/maintenance/${mid}`),
  maintenanceReport: (id) => api.get(`/cars/${id}/maintenance/report`, { responseType: 'blob' }),
  maintenanceReportAll: () => api.get('/cars/maintenance/report-all', { responseType: 'blob' }),
};

// ========== PROPERTIES ==========
export const propertiesAPI = {
  list: () => api.get('/properties'),
  listAll: () => api.get('/properties/all'),
  get: (id) => api.get(`/properties/${id}`),
  create: (formData) => api.post('/properties', formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
  update: (id, formData) => api.put(`/properties/${id}`, formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
  addPhoto: (id, formData) => api.post(`/properties/${id}/photos`, formData, { headers: { 'Content-Type': 'multipart/form-data' } }),
  removePhoto: (id, url) => api.delete(`/properties/${id}/photos`, { data: { url } }),
  delete: (id) => api.delete(`/properties/${id}`),
};

// ========== SETTINGS ==========
export const settingsAPI = {
  get: () => api.get('/settings'),
  update: (data) => api.put('/settings', data),
  getFees: () => api.get('/settings/installment-fees'),
  updateFees: (data) => api.put('/settings/installment-fees', data),
};

// ========== DRIVERS ==========
export const driversAPI = {
  // Motorista logado
  me: () => api.get('/drivers/me'),
  myDocuments: () => api.get('/drivers/me/documents'),
  setCarInterest: (car_id) => api.patch('/drivers/me/car-interest', { car_id }),
  uploadDocument: (tipo, formData) => api.post(`/drivers/me/documents?tipo=${tipo}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  uploadContrato: (formData) => api.post('/drivers/me/contrato', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  generateMyContract: () => api.post('/drivers/me/generate-contract', {}, { responseType: 'blob' }),
  myCharges: () => api.get('/drivers/me/charges'),
  currentCharge: () => api.get('/drivers/me/charges/current'),
  chargeDetail: (id) => api.get(`/drivers/me/charges/${id}`),
  myBalance: () => api.get('/drivers/me/balance'),
  myPayments: () => api.get('/drivers/me/payments'),
  submitAbatimento: (chargeId, formData) => api.post(`/drivers/me/charges/${chargeId}/abatimentos`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),

  // Admin
  list: (status) => api.get('/drivers', { params: { status } }),
  get: (id) => api.get(`/drivers/${id}`),
  adminCreate: (data) => api.post('/drivers/admin-create', data),
  adminUploadDoc: (driverId, tipo, formData) => api.post(`/drivers/${driverId}/documents?tipo=${tipo}`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }),
  updateDriver: (driverId, data) => api.patch(`/drivers/${driverId}/update`, data),
  autoGenerateCharges: (data) => api.post('/drivers/charges/auto-generate', data),
  generateContract: (driverId, data) => api.post(`/drivers/${driverId}/generate-contract`, data, { responseType: 'blob' }),
  deleteDriver: (driverId) => api.delete(`/drivers/${driverId}`),
  swapCar: (driverId, data) => api.post(`/drivers/${driverId}/swap-car`, data),
  swapHistory: (driverId) => api.get(`/drivers/${driverId}/swap-history`),
  generateCharges: (driverId, data) => api.post(`/drivers/${driverId}/generate-charges`, data),
  addPaymentEntry: (driverId, chargeId, data) => api.post(`/drivers/${driverId}/charges/${chargeId}/payment-entry`, data),
  getPaymentEntries: (driverId, chargeId) => api.get(`/drivers/${driverId}/charges/${chargeId}/payment-entries`),
  registerPayment: (driverId, data) => api.post(`/drivers/${driverId}/register-payment`, data),
  deleteCharge: (driverId, chargeId) => api.delete(`/drivers/${driverId}/charges/${chargeId}`),
  updateChargeDate: (driverId, chargeId, semana_ref) => api.patch(`/drivers/${driverId}/charges/${chargeId}/date`, { semana_ref }),
  deletePaymentEntry: (driverId, chargeId, entryId) => api.delete(`/drivers/${driverId}/charges/${chargeId}/payment-entries/${entryId}`),
  recalculateInterest: (driverId, data) => api.post(`/drivers/${driverId}/recalculate-interest`, data),
  approve: (id, data) => api.patch(`/drivers/${id}/approve`, data),
  reject: (id, data) => api.patch(`/drivers/${id}/reject`, data),
  activate: (id) => api.patch(`/drivers/${id}/activate`),
  confirmContract: (id) => api.patch(`/drivers/${id}/confirm-contract`),
  confirmCaucao: (id) => api.patch(`/drivers/${id}/confirm-caucao`),
  liberarCaucao: (id, liberar = true) => api.patch(`/drivers/${id}/liberar-caucao`, { liberar }),
  createCharge: (driverId, data) => api.post(`/drivers/${driverId}/charges`, data),
  approveAbatimento: (driverId, abatId) => api.patch(`/drivers/${driverId}/abatimentos/${abatId}/approve`),
  deleteAbatimento: (driverId, abatId) => api.delete(`/drivers/${driverId}/abatimentos/${abatId}`),
  reconciliar: (driverId) => api.post(`/admin/reconciliacao/run`, { driver_id: driverId }),
  addManutencao: (driverId, chargeId, formData) =>
    api.post(`/drivers/${driverId}/charges/${chargeId}/manutencao`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }),
  addAcrescimo: (driverId, data) => api.post(`/drivers/${driverId}/acrescimos`, data),
  removeAcrescimo: (driverId, acrescimoId) => api.delete(`/drivers/${driverId}/acrescimos/${acrescimoId}`),
  settlement: (driverId, data) => api.post(`/drivers/${driverId}/settlement`, data),
  lockDocument: (driverId, docId, fixado) => api.put(`/drivers/${driverId}/documents/${docId}/lock`, { fixado }),
  getDocuments: (driverId) => api.get(`/drivers/${driverId}/documents`),
};

// ========== PAYMENTS ==========
export const paymentsAPI = {
  tokenizeCard: (data) => api.post('/payments/tokenize-card', data),
  simulate: (valor) => api.post('/payments/simulate', { valor }),
  payCaucao: (data) => api.post('/payments/caucao', data),
  payWeekly: (chargeId, data) => api.post(`/payments/weekly/${chargeId}`, data),
  confirm: (id) => api.post(`/payments/${id}/confirm`),
  installmentOptions: () => api.get('/payments/installment-options'),
  publicKey: () => api.get('/payments/public-key'),
  cardToken: (data) => api.post('/payments/card-token', data),
  getPayment: (id) => api.get(`/payments/${id}`),
};

// ========== CONTRACT CLAUSES ==========
export const clausesAPI = {
  list: () => api.get('/contract-clauses'),
  update: (id, data) => api.put(`/contract-clauses/${id}`, data),
  create: (data) => api.post('/contract-clauses', data),
  remove: (id) => api.delete(`/contract-clauses/${id}`),
  reorder: (items) => api.put('/contract-clauses/reorder/batch', { items }),
};
