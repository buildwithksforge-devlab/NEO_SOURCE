import {useQuery} from "@tanstack/react-query";
import {useAuth} from "./auth";
import {supabase} from "@/integrations/supabase/client";
import {guardedRpc} from "./rpc-guard";
import {checkoutPosition,mapCheckoutFolio} from "./checkout-reconciliation";
import {useActivePropertyFilter} from "./branch-filter";

export function useCheckoutPosition(reservationId:string,enabled:boolean){
  const {organizationId,user,permissionsLoaded}=useAuth();
  const {branchId,filterKey}=useActivePropertyFilter();
  return useQuery({
    queryKey:["pms","checkout-position",organizationId,user?.id,reservationId,filterKey],
    enabled:enabled&&Boolean(organizationId&&user&&permissionsLoaded),
    staleTime:0,
    queryFn:async()=>{
      if(!organizationId)throw new Error("Organization required to review checkout.");
      const {data:stay,error:stayError}=await supabase.from("stays").select("id,branch_id")
        .eq("organization_id",organizationId).eq("reservation_id",reservationId).maybeSingle();
      if(stayError)throw stayError;
      if(!stay?.branch_id)throw new Error("Stay not available in your property scope.");
      if(branchId&&stay.branch_id!==branchId)throw new Error("Stay belongs to a different selected property.");
      const {data:folios,error:folioError}=await supabase.from("folios")
        .select("id,branch_id,reservation_id,folio_number,folio_type,currency,status")
        .eq("organization_id",organizationId).eq("stay_id",stay.id).order("id");
      if(folioError)throw folioError;
      const positions=await Promise.all((folios??[]).map(async(row)=>{
        if(row.reservation_id&&row.reservation_id!==reservationId)throw new Error("Folio belongs to a different reservation.");
        const {data,error}=await guardedRpc(supabase,"neo_folio_projection",{_folio:row.id});
        if(error)throw error;
        return mapCheckoutFolio(row,data,stay.branch_id);
      }));
      const {data:accommodation,error:accommodationError}=await guardedRpc(
        supabase,
        "neo_pms_checkout_accommodation_position",
        {_reservation:reservationId},
      );

      if(accommodationError)throw accommodationError;

      const folioPosition=checkoutPosition(positions);

      const integrity=(accommodation??{}) as {
        blocked?:boolean;
        reason?:string;
        message?:string;
        missing_nights?:number;
        missing_amount?:number;
        future_nights?:number;
        future_amount?:number;
        posted_accommodation?:number;
      };

      const missingAmount=
        Number(integrity.missing_amount??0);

      if(
        !Number.isFinite(missingAmount)
        || missingAmount<0
      ){
        throw new Error(
          "Accommodation reconciliation amount is invalid."
        );
      }

      /*
       * Folio position may currently be a credit.
       *
       * Example from the live defect:
       *
       *   current folio credit    39,000
       *   missing accommodation  78,000
       *   actual projected due   39,000
       *
       * Therefore calculate from the signed net position,
       * not amountDue alone.
       */
      const currentNet=
        folioPosition.amountDue-
        folioPosition.creditDue;

      const projectedNet = currentNet + missingAmount;

      // The RPC reports a stay-wide amount without a destination folio.
      // Keep posted balances separate when allocating it would require a guess.
      const canProjectAccommodation = positions.length === 1 && missingAmount > 0;

      return {
        ...folioPosition,

        amountDue: canProjectAccommodation ? Math.max(projectedNet, 0) : folioPosition.amountDue,

        creditDue:
          integrity.blocked===true
            ? 0
            : canProjectAccommodation ? Math.max(-projectedNet, 0) : folioPosition.creditDue,

        accommodation:{
          blocked:
            integrity.blocked===true,

          reason:String(
            integrity.reason??"clear"
          ),

          message:String(
            integrity.message??
            "Accommodation posting is reconciled."
          ),

          missingNights:Number(
            integrity.missing_nights??0
          ),

          missingAmount,

          futureNights:Number(
            integrity.future_nights??0
          ),

          futureAmount:Number(
            integrity.future_amount??0
          ),

          postedAccommodation:Number(
            integrity.posted_accommodation??0
          ),
        },
      };
    },
  });
}
