import {existsSync} from "node:fs";
if(existsSync(".env.local"))process.loadEnvFile(".env.local");
const base=process.env.SUPABASE_URL||process.env.VITE_SUPABASE_URL;
const key=process.env.SUPABASE_PUBLISHABLE_KEY||process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
if(!base||!key)throw Error("Public project configuration is missing");
const origin=new URL(base).origin;
const headers={apikey:key,"content-type":"application/json"};
const auth=await fetch(`${origin}/auth/v1/settings`,{headers,redirect:"manual",signal:AbortSignal.timeout(15000)});
if(!auth.ok)throw Error("Project Auth/public API is unavailable; do not deploy");
const transferColumn=await fetch(`${origin}/rest/v1/pos_orders?select=room_transfer_paid_total&limit=0`,{
 method:"GET",headers,redirect:"manual",signal:AbortSignal.timeout(15000),
});
const transferCode=transferColumn.ok?null:(await transferColumn.json().catch(()=>null))?.code??null;
console.log(JSON.stringify({column:"pos_orders.room_transfer_paid_total",status:transferColumn.status,code:transferCode}));
if(!transferColumn.ok&&(![401,403].includes(transferColumn.status)||transferCode!=="42501")){
 throw Error("Required POS room transfer column installation check failed; do not deploy the matching client");
}
const uuid="00000000-0000-4000-8000-000000000000";
const deliveryWorkspace=await fetch(`${origin}/rest/v1/rpc/neo_public_delivery_workspace`,{method:"POST",headers,body:JSON.stringify({_slug:""}),redirect:"manual",signal:AbortSignal.timeout(15000)});
if(!deliveryWorkspace.ok||(await deliveryWorkspace.json())!==null)throw Error("Public Delivery publication routine installation check failed");
for(const [name,body,expected] of [
 ["neo_public_menu_catalogue",{_org:uuid,_branch:uuid,_fulfilment:"pickup",_item:uuid},"[]"],
 ["neo_app_property_brand",{_branch:uuid},"null"],
]){
 const result=await fetch(`${origin}/rest/v1/rpc/${name}`,{method:"POST",headers,body:JSON.stringify(body),redirect:"manual",signal:AbortSignal.timeout(15000)});
 if(!result.ok||JSON.stringify(await result.json())!==expected)throw Error(`Public app routine installation check failed for ${name}`);
}
const missingRoutines=[];
for(const [name,body] of [
 ["neo_recipe_sheet_save",{_recipe:{},_components:[],_attempt:null}],
 ["neo_finance_set_restaurant_revenue_account",{_account:uuid}],
 ["neo_minibar_post_once",{_folio:uuid,_location:uuid,_lines:[],_room:null,_notes:null,_attempt:null}],
 ["neo_platform_run_checks",{_branch:uuid}],
 ["neo_platform_public_app_targets",{_branch:uuid}],
 ["neo_branch_in_scope",{_branch:uuid}],
 ["neo_delivery_dispatch_claim",{_job:uuid}],
 ["neo_payment_intent_claim_dispatch",{_intent:uuid,_token:""}],
 ["neo_station_login_admin",{_branch:uuid,_station:uuid}],
 ["neo_station_group_login_admin",{_branch:uuid,_stations:[uuid]}],
 ["neo_station_login_destination",{_branch:uuid}],
 ["neo_staff_duties_list",{_user:uuid}],
 ["neo_staff_duty_save",{_user:uuid,_role:uuid,_branch:uuid,_department:uuid,_stations:[]}],
 ["neo_staff_duty_save_details",{_user:uuid,_role:uuid,_branch:uuid,_department:uuid,_stations:[],_details:null}],
 ["neo_staff_duty_remove",{_user:uuid,_duty:uuid}],
 ["neo_order_production_coverage",{_order:uuid}],
 ["neo_simulation_recover_interrupted",{}],
 ["neo_procurement_create_rfq",{_request:uuid,_suppliers:[],_closes_at:null,_attempt:uuid,_title:null,_notes:null}],
 ["neo_procurement_record_rfq_dispatch",{_invite:uuid,_channel:null,_note:null}],
 ["neo_partner_supplier_rfqs",{_branch:uuid,_relationship:uuid}],
 ["neo_partner_supplier_quote_submit",{_branch:uuid,_relationship:uuid,_rfq:uuid,_lines:[],_notes:null,_attempt:uuid}],
 ["neo_procurement_record_supplier_quote",{_request:null,_supplier:null,_lines:[],_notes:null,_valid_until:null}],
 ["neo_procurement_recommend_supplier_quote",{_request:null,_quotation:null,_reason:"",_single_source:false}],
 ["neo_pos_submit_direct_mpesa_receipt",{_order:uuid,_account:uuid,_amount:0,_receipt:"",_evidence:""}],
 ["neo_pms_verify_direct_mpesa_receipt",{_folio:uuid,_account:uuid,_amount:0,_receipt:""}],
 ["neo_mpesa_direct_notice_matches",{_branch:uuid}],
 ["neo_mpesa_record_direct_notice",{_token_digest:"",_shortcode:"",_receipt:"",_amount:0,_bill_reference:null}],
 ["neo_mpesa_record_direct_notice_v2",{_token_digest:"",_shortcode:"",_receipt:"",_amount:0,_bill_reference:null,_transaction_at:null,_payer_name:null}],
 ["neo_pos_department_menu_availability",{_branch:uuid,_channel:"delivery"}],
 ["neo_guest_active_stay",{_org:uuid,_branch:uuid}],
 ["neo_guest_my_stays",{_org:uuid,_branch:uuid}],
 ["neo_guest_verify_stay",{_org:uuid,_branch:uuid,_reference:"",_detail:""}],
 ["neo_guest_create_request",{_org:uuid,_branch:uuid,_category:"concierge",_description:"",_priority:"normal"}],
 ["neo_guest_request_transport",{_org:uuid,_branch:uuid,_product:null,_pickup_at:null,_pickup_point:"",_destination:"",_passengers:1,_luggage:0,_travel_reference:null,_notes:null}],
 ["neo_guest_folio_projection",{_org:uuid,_branch:uuid}],
 ["neo_inventory_import_preflight",{_batch:uuid}],
 ["neo_owner_stock_correct",{_location:uuid,_item:uuid,_counted:0,_unit:"kg",_reason:"Unauthenticated release-gate probe",_attempt:uuid}],
 ["pms_group_master_folio",{_group:uuid}],
 ["pms_group_consolidate_folios",{_group:uuid}],
]){
 const result=await fetch(`${origin}/rest/v1/rpc/${name}`,{method:"POST",headers,body:JSON.stringify(body),redirect:"manual",signal:AbortSignal.timeout(15000)});
 let code=null;try{code=(await result.json()).code??null;}catch{}
 console.log(JSON.stringify({routine:name,status:result.status,code}));
 if(![401,403].includes(result.status)||code!=="42501")missingRoutines.push(`${name} (${result.status}${code?`, ${code}`:""})`);
}
if(missingRoutines.length)throw Error(`Required database routines are missing or have unsafe grants; do not deploy the matching client:\n${missingRoutines.join("\n")}`);
