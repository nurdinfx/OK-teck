import React, { useState, useEffect } from 'react';
import API from '../api';
import { motion } from 'framer-motion';
import { Download, ShieldCheck, Clock, Building, ArrowRight, LogOut, Package } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

const CustomerDashboard = () => {
    const [licenses, setLicenses] = useState([]);
    const [loading, setLoading] = useState(true);
    const [user, setUser] = useState(null);
    const navigate = useNavigate();

    useEffect(() => {
        const adminInfo = JSON.parse(localStorage.getItem('adminInfo'));
        if (!adminInfo) {
            navigate('/admin/login');
            return;
        }
        setUser(adminInfo);
        fetchLicenses();
    }, [navigate]);

    const fetchLicenses = async () => {
        try {
            const { data } = await API.get('/licenses/my');
            setLicenses(data);
        } catch (error) {
            console.error('Error fetching licenses:', error);
        } finally {
            setLoading(false);
        }
    };

    const handleDownload = async (productType) => {
        try {
            const response = await API.get(`/downloads/${productType}`, {
                responseType: 'blob'
            });

            const url = window.URL.createObjectURL(new Blob([response.data]));
            const link = document.createElement('a');
            link.href = url;
            
            // Map the correct installer filenames for download
            let fileName = `OK-TECH-${productType}-Setup.exe`;
            if (productType === 'POS_ONLINE') fileName = 'OK-TECH-POS-Online-Setup.exe';
            if (productType === 'POS' || productType === 'POS_OFFLINE') fileName = 'OK-TECH-POS-Offline-Setup.exe';

            link.setAttribute('download', fileName);
            document.body.appendChild(link);
            link.click();
            link.remove();
        } catch (error) {
            alert(error.response?.data?.message || 'Download failed. Please check your license status.');
        }
    };

    const handleLogout = () => {
        localStorage.removeItem('adminInfo');
        navigate('/admin/login');
    };

    if (loading) return <div className="min-h-screen bg-slate-50 flex items-center justify-center font-sans tracking-tight">Loading...</div>;

    return (
        <div className="min-h-screen bg-slate-50 font-sans tracking-tight text-slate-900">
            {/* Header */}
            <header className="bg-white border-b border-slate-200">
                <div className="max-w-7xl mx-auto px-6 py-4 flex justify-between items-center">
                    <div className="flex items-center gap-2.5 group cursor-pointer" onClick={() => navigate('/')}>
                        <img src="/images/logo.png" alt="OK TECH" className="w-9 h-9 object-contain rounded-lg group-hover:scale-105 transition-transform shadow-md shadow-blue-500/20" />
                        <span className="text-xl font-black text-slate-900 tracking-tighter uppercase">OK<span className="text-blue-600">TECH</span></span>
                    </div>
                    
                    <div className="flex items-center gap-6">
                        <div className="text-right hidden sm:block">
                            <p className="text-sm font-bold text-slate-900">{user?.email}</p>
                            <p className="text-[10px] font-black uppercase text-slate-400 tracking-widest">{user?.companyName}</p>
                        </div>
                        <button 
                            onClick={handleLogout}
                            className="p-2.5 bg-slate-100 rounded-xl text-slate-500 hover:text-[#f4511e] hover:bg-orange-50 transition-all active:scale-95"
                        >
                            <LogOut size={20} />
                        </button>
                    </div>
                </div>
            </header>

            <main className="max-w-7xl mx-auto px-6 py-12">
                <div className="mb-12">
                    <h1 className="text-4xl font-black text-slate-900 mb-2">My Systems</h1>
                    <p className="text-slate-500 font-medium">Access and download your licensed OK TECH POS systems.</p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                    {/* POS Offline System Card */}
                    <ProductCard 
                        title="POS Offline (Desktop)" 
                        description="Point of Sale solution designed for reliable offline retail and service business operations."
                        productType="POS"
                        licenses={licenses.filter(l => l.productType === 'POS' || l.productType === 'POS_OFFLINE')}
                        onDownload={() => handleDownload('POS')}
                    />

                    {/* POS Online Card */}
                    <ProductCard 
                        title="POS Online (Cloud)" 
                        description="Next-generation, cloud-based Point of Sale providing real-time sync across multiple branches."
                        productType="POS_ONLINE"
                        licenses={licenses.filter(l => l.productType === 'POS_ONLINE')}
                        onDownload={() => handleDownload('POS_ONLINE')}
                        pwaLink="https://ok-teck-f5vq.vercel.app"
                    />
                </div>
            </main>
        </div>
    );
};

const ProductCard = ({ title, description, productType, licenses, onDownload, pwaLink }) => {
    const activeLicense = licenses.find(l => l.status === 'Active');
    
    return (
        <motion.div 
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white rounded-3xl border border-slate-200 p-8 shadow-sm hover:shadow-xl transition-all group overflow-hidden relative"
        >
            <div className="absolute top-0 right-0 p-8 opacity-5 group-hover:scale-110 transition-transform">
                <Package size={120} />
            </div>

            <div className={`w-14 h-14 rounded-2xl flex items-center justify-center mb-6 shadow-lg ${productType === 'DETAIL_CARE' ? 'bg-emerald-600 shadow-emerald-500/20' : productType === 'HMS' ? 'bg-rose-600 shadow-rose-500/20' : 'bg-indigo-600 shadow-indigo-500/20'} text-white`}>
                <Package size={28} />
            </div>

            <h3 className="text-2xl font-black mb-3">{title}</h3>
            <p className="text-slate-500 text-sm font-medium mb-8 leading-relaxed">
                {description}
            </p>

            <div className="space-y-4 mb-8">
                {activeLicense ? (
                    <>
                        <div className="flex items-center gap-3 text-emerald-600 bg-emerald-50 p-4 rounded-2xl border border-emerald-100">
                            <ShieldCheck size={20} className="shrink-0" />
                            <div>
                                <p className="text-xs font-black uppercase tracking-widest leading-none mb-1">Active License</p>
                                <p className="text-sm font-bold">Valid until {new Date(activeLicense.expiryDate).toLocaleDateString()}</p>
                            </div>
                        </div>
                        {pwaLink ? (
                            <a 
                                href={productType === 'HMS' 
                                    ? `${pwaLink}/#/activate?key=${activeLicense.licenseKey}`
                                    : productType === 'POS_ONLINE'
                                    ? `${pwaLink}/#/activate?key=${activeLicense.licenseKey}`
                                    : `${pwaLink}/login?key=${activeLicense.licenseKey}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="w-full bg-slate-900 text-white p-5 rounded-2xl font-black text-sm uppercase tracking-widest flex items-center justify-center gap-3 hover:bg-slate-800 transition-all shadow-xl shadow-slate-900/10 active:scale-[0.98]"
                            >
                                <ArrowRight size={20} />
                                {productType === 'POS_ONLINE' ? 'Launch Cloud POS' : productType === 'HMS' ? 'Launch HMS PWA' : 'Launch Clinic PWA'}
                            </a>
                        ) : (
                            <button 
                                onClick={onDownload}
                                className="w-full bg-slate-900 text-white p-5 rounded-2xl font-black text-sm uppercase tracking-widest flex items-center justify-center gap-3 hover:bg-slate-800 transition-all shadow-xl shadow-slate-900/10 active:scale-[0.98]"
                            >
                                <Download size={20} />
                                Download System
                            </button>
                        )}
                    </>
                ) : (
                    <div className="flex items-center gap-3 text-slate-400 bg-slate-50 p-4 rounded-2xl border border-slate-100">
                        <Clock size={20} className="shrink-0" />
                        <div>
                            <p className="text-xs font-black uppercase tracking-widest leading-none mb-1">No Active License</p>
                            <p className="text-sm font-bold">Purchase to access download</p>
                        </div>
                    </div>
                )}
            </div>

            {!activeLicense && (
                <button className="w-full border-2 border-slate-900 text-slate-900 p-5 rounded-2xl font-black text-sm uppercase tracking-widest flex items-center justify-center gap-3 hover:bg-slate-900 hover:text-white transition-all active:scale-[0.98]">
                    Upgrade Now
                    <ArrowRight size={20} />
                </button>
            )}
        </motion.div>
    );
};

export default CustomerDashboard;
