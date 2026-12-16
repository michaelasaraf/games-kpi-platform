// Apple Ads attribution token for the Games KPI wrapper (KpiAppleAds.cs).
// AdServices is loaded at runtime, so the Xcode project needs no extra framework and
// iOS versions before 14.3 (no AdServices) still launch: they answer "unsupported".
// No App Tracking Transparency prompt is needed for AdServices.

#import <Foundation/Foundation.h>
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>

#if __has_feature(objc_arc)
#define GAMESKPI_AUTORELEASING __autoreleasing
#else
#define GAMESKPI_AUTORELEASING
#endif

static char* GamesKpiCopy(NSString* value)
{
    const char* utf8 = [value UTF8String];
    return strdup(utf8 != NULL ? utf8 : "");
}

// Returns the token, "unsupported", or "error:<reason>". The C# marshaller frees the string.
extern "C" char* GamesKpi_AdServicesToken(void)
{
    @autoreleasepool
    {
        if (@available(iOS 14.3, *))
        {
            dlopen("/System/Library/Frameworks/AdServices.framework/AdServices", RTLD_LAZY);
            Class attribution = NSClassFromString(@"AAAttribution");
            SEL selector = NSSelectorFromString(@"attributionTokenWithError:");
            if (attribution == nil || ![attribution respondsToSelector:selector])
                return GamesKpiCopy(@"unsupported");

            typedef NSString* (*TokenFunction)(id, SEL, NSError* GAMESKPI_AUTORELEASING *);
            TokenFunction tokenFunction = (TokenFunction)[attribution methodForSelector:selector];
            NSError* GAMESKPI_AUTORELEASING error = nil;
            NSString* token = tokenFunction(attribution, selector, &error);
            if (token.length > 0)
                return GamesKpiCopy(token);

            NSString* reason = error != nil ? [NSString stringWithFormat:@"%ld %@", (long)error.code, error.localizedDescription] : @"empty token";
            return GamesKpiCopy([@"error:" stringByAppendingString:reason]);
        }
        return GamesKpiCopy(@"unsupported");
    }
}
