/** @odoo-module **/

import { Component, proxy, signal, useProps } from '@odoo/owl';
import { registry } from '@web/core/registry';
import { useService } from '@web/core/utils/hooks';
import { standardFieldProps } from '@web/views/fields/standard_field_props';

export class AslanOmniPairingWidget extends Component {
    static template = 'aslan_omni.PairingWidget';

    props = useProps(standardFieldProps);
    codeInput = signal.ref();

    setup() {
        this.orm = useService('orm');
        // Pre-populate deviceId from the record so the "paired" state shows on load.
        const existingDeviceId = this.props.record.data?.aslan_omni_device_id || '';
        this.state = proxy({
            step: existingDeviceId ? 'done' : 'idle',
            code: '',
            deviceId: existingDeviceId,
            errorMsg: '',
        });
    }

    onCodeInput(ev) {
        // aslan-omni-api moved pairing codes from 8 hex chars (32 bits) to 12
        // hex chars (48 bits) to defeat distributed brute-force; it still
        // accepts legacy 8-char codes for in-flight old terminals, so admit
        // both lengths here. Cap at 12 so overpaste is truncated cleanly.
        this.state.code = ev.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
        ev.target.value = this.state.code;
    }

    async onSubmitCode() {
        const code = this.state.code;
        if (code.length !== 8 && code.length !== 12) return;

        // A payment method that has never been saved has no resId yet, which
        // makes orm.read/orm.write throw. Ask the user to save first.
        const resId = this.props.record.resId;
        if (!resId) {
            this.state.step = 'error';
            this.state.errorMsg = 'Enregistrez la méthode de paiement avant de lancer l\'appairage.';
            return;
        }

        const [paymentMethod] = await this.orm.read('pos.payment.method', [resId], ['aslan_omni_api_url']);
        const apiUrl = paymentMethod.aslan_omni_api_url || 'https://api.aslanpay.ma/omni';

        if (!apiUrl.startsWith('https://')) {
            this.state.step = 'error';
            this.state.errorMsg = "L'URL de l'API doit utiliser HTTPS.";
            return;
        }

        this.state.step = 'loading';
        try {
            const resp = await fetch(`${apiUrl}/cloud/pair`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pairingCode: code }),
            });
            const data = await resp.json();
            if (!resp.ok) {
                this.state.step = 'error';
                this.state.errorMsg = data.error || `Erreur ${resp.status}`;
                return;
            }
            const updates = {
                aslan_omni_device_id: data.deviceId,
                aslan_omni_api_key: data.apiKey,
            };
            // Older APIs don't return acquirer; keep the field's current value then.
            if (data.acquirer === 'naps' || data.acquirer === 'vps') {
                updates.aslan_omni_acquirer = data.acquirer;
            }
            await this.orm.write('pos.payment.method', [resId], updates);
            this.state.deviceId = data.deviceId;
            this.state.step = 'done';
        } catch (_err) {
            this.state.step = 'error';
            this.state.errorMsg = 'Erreur réseau. Vérifiez la connexion.';
        }
    }

    reset() {
        Object.assign(this.state, { step: 'idle', code: '', errorMsg: '' });
    }

    async onRevoke() {
        if (!confirm('Dissocier ce terminal Aslan Omni ? Le terminal devra être réassocié pour accepter des paiements depuis Odoo.')) return;

        const resId = this.props.record.resId;
        const [paymentMethod] = await this.orm.read('pos.payment.method', [resId], [
            'aslan_omni_api_url', 'aslan_omni_api_key', 'aslan_omni_device_id',
        ]);
        const apiUrl   = paymentMethod.aslan_omni_api_url   || 'https://api.aslanpay.ma/omni';
        const apiKey   = paymentMethod.aslan_omni_api_key;
        const deviceId = paymentMethod.aslan_omni_device_id;

        this.state.step = 'revoking';
        try {
            // Merchant-side revoke — requires apiKey auth, targets the specific device.
            // Best-effort: always clear locally even if the request fails.
            if (apiKey && deviceId) {
                await fetch(`${apiUrl}/cloud/devices/${deviceId}/revoke`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${apiKey}`,
                    },
                    body: '{}',
                }).catch(() => {});
            }
        } finally {
            // Always clear local fields regardless of network outcome.
            await this.orm.write('pos.payment.method', [resId], {
                aslan_omni_device_id: false,
                aslan_omni_api_key: false,
            });
            Object.assign(this.state, { step: 'idle', code: '', deviceId: '', errorMsg: '' });
        }
    }
}

registry.category('fields').add('aslan_omni_pairing', {
    component: AslanOmniPairingWidget,
    displayName: 'Aslan Omni Pairing',
    supportedTypes: ['char'],
});
